; Theorem 1 -- Zero-allocation $err_tag/$err_val error-slot ABI bisimulation.
;
; Two machines:
;   S  the algebraic Effect semantics: Exit<A, E> = Success(a) | Failure(tag, e)
;      with Effect.succeed, Effect.fail, yield* (flatMap), Effect.catchTag,
;      Effect.catchAll.
;   M  the emitted Wasm, transcribed from src/aot/compiler.silk:
;        emitFail     global.set $err_val ; global.set $err_tag ; jumpFail
;        failCheck    global.get $err_tag ; br_if <failure target>
;        emitCatch    global.get $err_tag ; [i32.const tagId ; i32.eq] ; if
;                       payload := $err_val ; tagTmp := $err_tag
;                       i32.const 0 ; global.set $err_tag ; <handler>
;        emitFunction (host entry) i32.const 0 ; global.set $err_tag
;      m = ($err_tag : i32, $err_val : i64, res : i64 on the operand stack)
;
; A failed Exit lives in two Wasm globals and the result slot: no heap cell is
; ever allocated for it. Success writes NO global: $err_tag stays what it was.
; That is why every computation must be entered with $err_tag = 0, and why a
; catch that forgets to clear the tag leaks a stale failure into the next call.
;
; Relation: abs(m) = e. 1.0 shows abs equality is exactly host-observable
; equality, so the per-combinator lemmas 1.1-1.9 form a bisimulation.
;
; Every (check-sat) is announced by (echo "@check <kind> <id> <expect>").
; `premise` checks prove the hypotheses are satisfiable (the obligation that
; follows is not vacuous). proofs/verify.mjs matches Z3 stdout against them and
; rewrites the `; BEGIN x` .. `; END x` blocks to seed bugs.
(set-option :produce-models true)
(define-sort I32 () (_ BitVec 32))
(define-sort I64 () (_ BitVec 64))

; ABI constants pinned against src/aot/compiler.silk by verify.mjs.
(define-const GLOBAL_ERR_TAG Int 0)
(define-const GLOBAL_ERR_VAL Int 1)

(declare-datatypes ((Exit 0)) (((Success (sval I64)) (Failure (ftag I32) (fval I64)))))
(declare-datatypes ((M 0)) (((mk-m (tag I32) (val I64) (res I64)))))
(define-const OK I32 #x00000000)
(define-const ZERO I64 #x0000000000000000)

; Error tag ids are 1..N: a Failure never carries tag 0.
(define-fun wf ((e Exit)) Bool (=> ((_ is Failure) e) (not (= (ftag e) OK))))

; Abstraction: what Exit a machine state denotes.
(define-fun abs ((m M)) Exit
  (ite (= (tag m) OK) (Success (res m)) (Failure (tag m) (val m))))
; What the host can read through the exported getters.
(define-fun obs-eq ((a M) (b M)) Bool
  (and (= (tag a) (tag b))
       (ite (= (tag a) OK) (= (res a) (res b)) (= (val a) (val b)))))
; Canonical machine state for an Exit.
(define-fun conc ((e Exit)) M
  (ite ((_ is Success) e) (mk-m OK ZERO (sval e)) (mk-m (ftag e) (fval e) ZERO)))

; ---- S: algebraic semantics ------------------------------------------------
(declare-fun k (I64) Exit)   ; continuation after yield*
(declare-fun h (I64) Exit)   ; catch handler
(define-fun s-flatMap ((e Exit)) Exit (ite ((_ is Success) e) (k (sval e)) e))
(define-fun s-catchTag ((e Exit) (t I32)) Exit
  (ite (and ((_ is Failure) e) (= (ftag e) t)) (h (fval e)) e))
(define-fun s-catchAll ((e Exit)) Exit (ite ((_ is Failure) e) (h (fval e)) e))

; ---- M: emitted Wasm -------------------------------------------------------
; A compiled sub-computation whose Exit is e, started in m. Success writes no
; $err_tag (the tag is whatever it was on entry) and may leave any stale
; $err_val; failure writes both globals and a zero result.
(define-fun exec ((e Exit) (m M) (stale I64)) M
  (ite ((_ is Success) e) (mk-m (tag m) stale (sval e))
       (mk-m (ftag e) (fval e) ZERO)))

; BEGIN succeed
(define-fun m-succeed ((m M) (a I64)) M (mk-m (tag m) (val m) a))
; END succeed

; BEGIN fail
(define-fun m-fail ((m M) (t I32) (v I64)) M (mk-m t v ZERO))
; END fail

; BEGIN fail-check
(define-fun propagates ((m M)) Bool (not (= (tag m) OK)))
; END fail-check
(define-fun m-unwind ((m M)) M (mk-m (tag m) (val m) ZERO))

; yield* / direct call: callee outcome m1, then failCheck, then continuation.
(define-fun m-yield ((m1 M) (stale I64)) M
  (ite (propagates m1) (m-unwind m1) (exec (k (res m1)) m1 stale)))

; tagId = 0 is catchAll; tagId != 0 is catchTag with one i32.eq.
; BEGIN catch-cond
(define-fun catch-hit ((tagId I32) (m M)) Bool
  (ite (= tagId OK) (not (= (tag m) OK)) (= (tag m) tagId)))
; END catch-cond

; BEGIN catch-payload
(define-fun catch-payload ((m M)) I64 (val m))
; END catch-payload

; tagTmp, read before the clear, so `fail(err)` re-raises the original tag.
; BEGIN catch-tag-local
(define-fun caught-tag ((before M) (entered M)) I32 (tag before))
; END catch-tag-local

; BEGIN catch-clear
(define-fun catch-enter ((m M)) M (mk-m OK (val m) (res m)))
; END catch-clear

(define-fun m-catch ((tagId I32) (m1 M) (stale I64)) M
  (ite (catch-hit tagId m1)
       (exec (h (catch-payload m1)) (catch-enter m1) stale)
       m1))

; Exported entry point: start from a clean error register.
; BEGIN host-entry
(define-fun m-entry ((m M)) M (mk-m OK (val m) (res m)))
; END host-entry

(declare-const m0 M)
(declare-const mA M)
(declare-const mB M)
(declare-const e1 Exit)
(declare-const e2 Exit)
(declare-const a I64)
(declare-const v I64)
(declare-const t I32)
(declare-const s1 I64)
(declare-const s2 I64)
(declare-const s3 I64)

; ---------------------------------------------------------------------------
; 1.0  abs is a bisimulation relation: two machine states denote the same
; Exit exactly when the host cannot tell them apart, and every well-formed
; Exit has a machine state.
; ---------------------------------------------------------------------------
(push)
(echo "@check premise 1.0-abs-is-observational-equality sat")
(check-sat)
(assert (not (and (= (= (abs mA) (abs mB)) (obs-eq mA mB))
                  (wf (abs mA))
                  (=> (wf e1) (= (abs (conc e1)) e1)))))
(echo "@check obligation 1.0-abs-is-observational-equality unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 1.1  Effect.succeed(a): Success(a), and no global is written.
; ---------------------------------------------------------------------------
(push)
(assert (= (tag m0) OK))
(echo "@check premise 1.1-succeed sat")
(check-sat)
(assert (not (and (= (abs (m-succeed m0 a)) (Success a))
                  (= (tag (m-succeed m0 a)) (tag m0))
                  (= (val (m-succeed m0 a)) (val m0)))))
(echo "@check obligation 1.1-succeed unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 1.2  Effect.fail(tag, v): Failure(tag, v), whatever was in the registers.
; ---------------------------------------------------------------------------
(push)
(assert (not (= t OK)))
(echo "@check premise 1.2-fail sat")
(check-sat)
(assert (not (= (abs (m-fail m0 t v)) (Failure t v))))
(echo "@check obligation 1.2-fail unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 1.3  yield* (call ; failCheck ; continuation) is flatMap. A failure unwinds
; with $err_tag and $err_val intact; the continuation is entered with
; $err_tag = 0.
; ---------------------------------------------------------------------------
(push)
(define-const y1 M (exec e1 m0 s1))
(define-const yo M (m-yield y1 s2))
(assert (and (= (tag m0) OK) (wf e1) (wf (k (sval e1)))))
(echo "@check premise 1.3-yield-star-is-flatMap sat")
(check-sat)
(assert (not (and (= (abs yo) (s-flatMap e1))
                  (=> ((_ is Failure) e1)
                      (and (= (tag yo) (ftag e1)) (= (val yo) (fval e1))))
                  (=> ((_ is Success) e1) (= (tag y1) OK)))))
(echo "@check obligation 1.3-yield-star-is-flatMap unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 1.4  Effect.catchTag: selective dispatch. The matching tag runs the handler
; on the payload with $err_tag cleared; any other tag skips the handler and
; keeps $err_tag and $err_val intact.
; ---------------------------------------------------------------------------
(push)
(define-const c1 M (exec e1 m0 s1))
(define-const co M (m-catch t c1 s2))
(assert (and (= (tag m0) OK) (not (= t OK)) (wf e1) (wf (h (fval e1)))))
(echo "@check premise 1.4-catchTag-selective-dispatch sat")
(check-sat)
(assert (not (and (= (abs co) (s-catchTag e1 t))
                  (=> (and ((_ is Failure) e1) (not (= (ftag e1) t)))
                      (and (= (tag co) (ftag e1)) (= (val co) (fval e1))))
                  (=> (catch-hit t c1) (= (tag (catch-enter c1)) OK)))))
(echo "@check obligation 1.4-catchTag-selective-dispatch unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 1.5  Effect.catchAll: every failure runs the handler on its payload.
; ---------------------------------------------------------------------------
(push)
(define-const d1 M (exec e1 m0 s1))
(define-const do M (m-catch OK d1 s2))
(assert (and (= (tag m0) OK) (wf e1) (wf (h (fval e1)))))
(echo "@check premise 1.5-catchAll sat")
(check-sat)
(assert (not (and (= (abs do) (s-catchAll e1))
                  (=> (catch-hit OK d1) (= (tag (catch-enter d1)) OK)))))
(echo "@check obligation 1.5-catchAll unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 1.6  Re-raise: a handler that fails with its own binding raises the original
; tag and payload (catchAll(e, err => fail(err)) = e).
; ---------------------------------------------------------------------------
(push)
(define-const r1 M (exec e1 m0 s1))
(define-const r2 M (catch-enter r1))
(define-const ro M (m-fail r2 (caught-tag r1 r2) (catch-payload r1)))
(assert (and (= (tag m0) OK) (wf e1) ((_ is Failure) e1)))
(echo "@check premise 1.6-reraise-keeps-tag-and-payload sat")
(check-sat)
(assert (not (= (abs ro) e1)))
(echo "@check obligation 1.6-reraise-keeps-tag-and-payload unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 1.7  Sequential calls inside one function: catchTag(e1, t, h) then yield* k.
; A handled failure leaves no stale tag for the next call to trip over.
; ---------------------------------------------------------------------------
(push)
(define-const q1 M (exec e1 m0 s1))
(define-const q2 M (m-catch t q1 s2))
(define-const qo M (m-yield q2 s3))
(assert (and (= (tag m0) OK) (not (= t OK)) (wf e1) (wf (h (fval e1)))
             (wf (k (sval e1))) (wf (k (sval (h (fval e1)))))))
(echo "@check premise 1.7-no-stale-tag-after-catch sat")
(check-sat)
(assert (not (and (= (abs qo) (s-flatMap (s-catchTag e1 t)))
                  (=> ((_ is Success) (s-catchTag e1 t)) (= (tag q2) OK)))))
(echo "@check obligation 1.7-no-stale-tag-after-catch unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 1.8  Sequential host calls: the first export fails and leaves its tag in the
; global; the second export still denotes its own Exit.
; ---------------------------------------------------------------------------
(push)
(define-const h1 M (exec e1 (m-entry m0) s1))
(define-const h2 M (exec e2 (m-entry h1) s2))
(assert (and (wf e1) (wf e2)))
(push)
(assert (and ((_ is Failure) e1) ((_ is Success) e2)))
(echo "@check premise 1.8-no-stale-tag-across-host-calls sat")
(check-sat)
(pop)
(assert (not (and (= (abs h1) e1) (= (abs h2) e2))))
(echo "@check obligation 1.8-no-stale-tag-across-host-calls unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 1.9  Nested recovery: catchAll(catchTag(e1, t, h), h) then yield* k.
; ---------------------------------------------------------------------------
(push)
(define-const n1 M (exec e1 m0 s1))
(define-const n2 M (m-catch t n1 s2))
(define-const n3 M (m-catch OK n2 s3))
(define-const inner Exit (s-catchTag e1 t))
(assert (and (= (tag m0) OK) (not (= t OK)) (wf e1) (wf (h (fval e1)))
             (wf (h (fval (h (fval e1)))))))
(echo "@check premise 1.9-nested-catch sat")
(check-sat)
(assert (not (= (abs n3) (s-catchAll inner))))
(echo "@check obligation 1.9-nested-catch unsat")
(check-sat)
(pop)
