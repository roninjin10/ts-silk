; Theorem 2 -- Effect.scoped + Effect.acquireRelease: linear-memory LIFO
; finalizer stack soundness.
;
; Machine, transcribed from src/aot/compiler.silk:
;   $scope_push(closure, resource)       emitScopePushRuntime
;     if $scope_sp >= scopeLimit: unreachable
;     mem[$scope_sp] = closure ; mem[$scope_sp + 8] = resource ; $scope_sp += 16
;   $scope_close(mark)                   emitScopeCloseRuntime
;     if $scope_sp <= mark: return
;     savedTag = $err_tag ; savedVal = $err_val ; $err_tag = 0
;     loop: if $scope_sp <= mark: break
;           $scope_sp -= 16
;           call_indirect finalizer(mem[$scope_sp], mem[$scope_sp + 8])
;           $err_tag = 0
;     $err_tag = savedTag ; $err_val = savedVal
;   Effect.scoped(eff)                   emitScoped
;     mark = $scope_sp ; block { eff } ; $scope_close(mark) ; failCheck
;   Effect.acquireRelease(acq, rel)      I_ACQUIRE_RELEASE
;     r = acq ; failCheck ; $scope_push(rel, r)
;   Layout (Stage 6): scopeBase is 16-aligned, scopeLimit = heapBase is a
;     multiple of 4096 and heapBase >= scopeBase + SCOPE_STACK_MIN_BYTES.
;
; Ghost state: A is the abstract stack (entry i at index i, n entries) and
; log is the sequence of finalizer calls made by one $scope_close.
;
; The loop is unbounded, so the proof is inductive: 2.2 (invariant holds on
; entry), 2.3 (one iteration preserves it), 2.4 (invariant + exit implies the
; postcondition). Quantified invariants are checked at Skolem indices j, k, i:
; an obligation refuted at an arbitrary index holds at every index.
(set-option :produce-models true)

; ABI constants pinned against src/aot/compiler.silk by verify.mjs.
(define-const GLOBAL_SCOPE_SP Int 3)
(define-const SCOPE_ENTRY_BYTES Int 16)
(define-const SCOPE_STACK_MIN_BYTES Int 2048)

(declare-datatypes ((Ent 0)) (((mk-ent (clo Int) (rsrc Int)))))
(declare-datatypes ((Rel 0)) (((mk-rel (slot Int) (ent Ent)))))
(define-sort Mem () (Array Int Int))
(define-sort Stack () (Array Int Ent))
(define-sort Log () (Array Int Rel))

(declare-const B Int)   ; scopeBase
(declare-const L Int)   ; scopeLimit = heapBase
(define-fun layout () Bool
  (and (>= B 16) (= (mod B 16) 0) (= (mod L 4096) 0)
       (>= L (+ B SCOPE_STACK_MIN_BYTES)) (< L 4294967296)))
(define-fun addr ((i Int)) Int (+ B (* 16 i)))
(define-fun index ((a Int)) Int (div (- a B) 16))
(define-const CAP Int (index L))

; Representation invariant at index j: linear memory below $scope_sp holds
; exactly the abstract stack, and $scope_sp stays inside [scopeBase, scopeLimit].
(define-fun rep-at ((sp Int) (mem Mem) (A Stack) (n Int) (j Int)) Bool
  (and (= sp (addr n)) (<= 0 n) (<= sp L)
       (=> (and (<= 0 j) (< j n))
           (and (= (select mem (addr j)) (clo (select A j)))
                (= (select mem (+ (addr j) 8)) (rsrc (select A j)))))))

; ---- $scope_push -----------------------------------------------------------
; BEGIN push-guard
(define-fun push-traps ((sp Int)) Bool (>= sp L))
; END push-guard

; BEGIN push-store
(define-fun push-mem ((sp Int) (mem Mem) (c Int) (r Int)) Mem
  (store (store mem sp c) (+ sp 8) r))
; END push-store

; BEGIN push-bump
(define-fun push-sp ((sp Int)) Int (+ sp SCOPE_ENTRY_BYTES))
; END push-bump

; ---- $scope_close ----------------------------------------------------------
; BEGIN close-guard
(define-fun close-done ((sp Int) (mark Int)) Bool (<= sp mark))
; END close-guard

; BEGIN close-pop
(define-fun pop-sp ((sp Int)) Int (- sp SCOPE_ENTRY_BYTES))
; END close-pop

; Address of the entry whose closure and resource feed call_indirect.
; `done` is the number of finalizers this close has already run.
; BEGIN close-slot
(define-fun fin-addr ((sp Int) (mark Int) (done Int)) Int (pop-sp sp))
; END close-slot

; $err_tag written before the loop and after every finalizer.
; BEGIN close-err-clear
(define-fun fin-entry-tag ((cur Int)) Int 0)
; END close-err-clear

; $err_tag / $err_val written after the loop.
; BEGIN close-err-restore
(define-fun close-exit-tag ((saved Int) (cur Int)) Int saved)
(define-fun close-exit-val ((saved Int) (cur Int)) Int saved)
; END close-err-restore

; ---- Effect.scoped / Effect.acquireRelease ---------------------------------
; mark is read before the body runs.
; BEGIN scoped-mark
(define-fun scoped-mark ((spEntry Int) (spBody Int)) Int spEntry)
; END scoped-mark

; The body sits in a failure block: success and typed failure both fall into
; the $scope_close call.
; BEGIN scoped-close
(define-fun scoped-closes ((bodyTag Int)) Bool true)
; END scoped-close

; A failed acquire branches past $scope_push.
; BEGIN acquire-guard
(define-fun registers ((acquireTag Int)) Bool (= acquireTag 0))
; END acquire-guard

; Loop invariant of $scope_close at index k. n0 entries on entry, ml entries
; below the mark, n entries now, ln finalizers run.
(define-fun inv-at ((n0 Int) (ml Int) (n Int) (ln Int) (log Log) (A Stack) (k Int)) Bool
  (and (= (+ n ln) n0) (<= ml n) (<= 0 ln)
       (=> (and (<= 0 k) (< k ln))
           (and (= (slot (select log k)) (- n0 1 k))
                (= (ent (select log k)) (select A (- n0 1 k)))))))

(declare-const sp Int)
(declare-const mem Mem)
(declare-const mem2 Mem)
(declare-const A Stack)
(declare-const n Int)
(declare-const n0 Int)
(declare-const ml Int)
(declare-const ln Int)
(declare-const log Log)
(declare-const mark Int)
(declare-const j Int)
(declare-const k Int)
(declare-const k2 Int)
(declare-const i Int)
(declare-const c Int)
(declare-const r Int)

; ---------------------------------------------------------------------------
; 2.0  Layout: the finalizer stack holds at least 128 entries and ends exactly
; on an entry boundary.
; ---------------------------------------------------------------------------
(push)
(assert layout)
(echo "@check premise 2.0-layout-capacity sat")
(check-sat)
(assert (not (and (>= CAP 128) (= (addr CAP) L))))
(echo "@check obligation 2.0-layout-capacity unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 2.1  $scope_push: bounded depth. A push that does not trap writes two cells
; inside [scopeBase, scopeLimit), keeps the representation, and puts (c, r) on
; top. It traps exactly when the stack is full, so depth never exceeds CAP and
; the bump heap above scopeLimit is never written.
; ---------------------------------------------------------------------------
(push)
(define-const p-sp Int (push-sp sp))
(define-const p-mem Mem (push-mem sp mem c r))
(define-const p-A Stack (store A n (mk-ent c r)))
(assert (and layout (rep-at sp mem A n j)))
(echo "@check premise 2.1-push-bounded-and-represented sat")
(check-sat)
(assert (not (and (= (push-traps sp) (= n CAP))
                  (<= n CAP)
                  (=> (not (push-traps sp))
                      (and (<= B sp) (<= (+ sp 16) L)
                           (rep-at p-sp p-mem p-A (+ n 1) j)
                           (rep-at p-sp p-mem p-A (+ n 1) n)
                           (= (select p-A n) (mk-ent c r))
                           (<= (+ n 1) CAP))))))
(echo "@check obligation 2.1-push-bounded-and-represented unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 2.2  $scope_close, induction base: the invariant holds before the first
; iteration (nothing run yet).
; ---------------------------------------------------------------------------
(push)
(assert (and layout (rep-at sp mem A n0 j) (= mark (addr ml)) (<= 0 ml) (<= mark sp)))
(echo "@check premise 2.2-close-invariant-holds-on-entry sat")
(check-sat)
(assert (not (inv-at n0 ml n0 0 log A k)))
(echo "@check obligation 2.2-close-invariant-holds-on-entry unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 2.3  $scope_close, induction step: one iteration pops the newest entry,
; calls its finalizer with its own closure and resource, and preserves both
; invariants. The finalizer may push and pop above the new $scope_sp (it runs
; after the pop) but leaves cells below it alone and returns balanced.
; $scope_sp strictly decreases and never passes the mark: the loop terminates.
; ---------------------------------------------------------------------------
(push)
(define-const sp1 Int (pop-sp sp))
(define-const fa Int (fin-addr sp mark ln))
(define-const called Ent (mk-ent (select mem fa) (select mem (+ fa 8))))
(define-const log1 Log (store log ln (mk-rel (index fa) called)))
(assert (and layout (= mark (addr ml)) (<= 0 ml)
             (rep-at sp mem A n j) (rep-at sp mem A n (- n 1))
             (inv-at n0 ml n ln log A k)
             (not (close-done sp mark))))
; Frame of the finalizer call, at the two cells of entry j.
(assert (=> (< (addr j) sp1) (= (select mem2 (addr j)) (select mem (addr j)))))
(assert (=> (< (+ (addr j) 8) sp1) (= (select mem2 (+ (addr j) 8)) (select mem (+ (addr j) 8)))))
(echo "@check premise 2.3-close-step-pops-newest-first sat")
(check-sat)
(assert (not (and (rep-at sp1 mem2 A (- n 1) j)
                  (inv-at n0 ml (- n 1) (+ ln 1) log1 A k)
                  (= called (select A (- n 1)))
                  (<= mark sp1) (< sp1 sp))))
(echo "@check obligation 2.3-close-step-pops-newest-first unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 2.4  $scope_close, exit: invariant + loop exit give the postcondition.
;   - $scope_sp is restored to exactly the mark;
;   - every entry i registered above the mark was released (log index n0-1-i
;     holds slot i with its own closure and resource);
;   - log slots strictly decrease: strict reverse (LIFO) order, and no entry is
;     released twice;
;   - nothing below the mark is released.
; ---------------------------------------------------------------------------
(push)
(assert (and layout (= mark (addr ml)) (<= 0 ml)
             (rep-at sp mem A n j)
             (inv-at n0 ml n ln log A k)
             (inv-at n0 ml n ln log A k2)
             (inv-at n0 ml n ln log A (- n0 1 i))
             (close-done sp mark)))
(echo "@check premise 2.4-close-exit-exactly-once-reverse-order sat")
(check-sat)
(assert (not (and (= sp mark)
                  (= ln (- n0 ml))
                  (=> (and (<= ml i) (< i n0))
                      (and (<= 0 (- n0 1 i)) (< (- n0 1 i) ln)
                           (= (slot (select log (- n0 1 i))) i)
                           (= (ent (select log (- n0 1 i))) (select A i))))
                  (=> (and (<= 0 k) (< k k2) (< k2 ln))
                      (> (slot (select log k)) (slot (select log k2))))
                  (=> (and (<= 0 k) (< k ln))
                      (and (<= ml (slot (select log k))) (< (slot (select log k)) n0))))))
(echo "@check obligation 2.4-close-exit-exactly-once-reverse-order unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 2.5  $scope_close keeps the pending typed failure. Every finalizer starts
; with $err_tag = 0; a failure raised by a finalizer (ft, fv) is discarded; on
; exit $err_tag and $err_val are exactly what they were on entry.
; ---------------------------------------------------------------------------
(push)
(declare-const tag0 Int)
(declare-const val0 Int)
(declare-const ft Int)
(declare-const fv Int)
(define-const head0 Int (fin-entry-tag tag0))     ; before the loop
(define-const head1 Int (fin-entry-tag ft))       ; after a finalizer
(push)
(assert (and (not (= tag0 0)) (not (= ft 0)) (not (= ft tag0)) (not (= fv val0))))
(echo "@check premise 2.5-close-preserves-pending-failure sat")
(check-sat)
(pop)
(assert (not (and (= head0 0) (= head1 0)
                  (= (close-exit-tag tag0 head1) tag0)
                  (= (close-exit-val val0 fv) val0))))
(echo "@check obligation 2.5-close-preserves-pending-failure unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 2.6  Effect.scoped on BOTH paths. The body returns with nb >= ne entries
; (inductively it never pops below its own entry level) and any $err_tag.
; $scope_close is used through its contract (2.2-2.5). Then: $scope_sp is back
; at the exact entry level, all nb - ne resources were released, and the
; body's Exit (success or typed failure) is still pending.
; ---------------------------------------------------------------------------
(push)
(declare-const sp0 Int)
(declare-const ne Int)
(declare-const spb Int)
(declare-const nb Int)
(declare-const tagb Int)
(declare-const valb Int)
(declare-const spc Int)
(declare-const lnc Int)
(declare-const tagc Int)
(declare-const valc Int)
(define-const smark Int (scoped-mark sp0 spb))
(assert (and layout (= sp0 (addr ne)) (<= 0 ne) (= spb (addr nb)) (<= ne nb) (<= spb L)))
; Contract of $scope_close(smark) entered in the body's final state.
(assert (=> (<= smark spb)
            (and (= spc smark) (= lnc (- nb (index smark))) (= tagc tagb) (= valc valb))))
(define-const spf Int (ite (scoped-closes tagb) spc spb))
(define-const released Int (ite (scoped-closes tagb) lnc 0))
(define-const tagf Int (ite (scoped-closes tagb) tagc tagb))
(define-const valf Int (ite (scoped-closes tagb) valc valb))
(push)
(assert (and (= tagb 0) (> nb ne)))
(echo "@check premise 2.6-scoped-normal-return sat")
(check-sat)
(pop)
(push)
(assert (and (not (= tagb 0)) (> nb ne)))
(echo "@check premise 2.6-scoped-typed-failure sat")
(check-sat)
(pop)
(assert (not (and (= spf sp0) (= released (- nb ne)) (= tagf tagb) (= valf valb))))
(echo "@check obligation 2.6-scoped-restores-sp-on-both-paths unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 2.7  Effect.acquireRelease registers exactly one finalizer per successful
; acquire, bound to the acquired resource, and none for a failed acquire.
; ---------------------------------------------------------------------------
(push)
(declare-const acqTag Int)
(declare-const acqRes Int)
(declare-const relClo Int)
(define-const a-n Int (ite (registers acqTag) (+ n 1) n))
(define-const a-A Stack (ite (registers acqTag) (store A n (mk-ent relClo acqRes)) A))
(assert (<= 0 n))
(echo "@check premise 2.7-acquire-registers-once-on-success-only sat")
(check-sat)
(assert (not (and (=> (not (= acqTag 0)) (and (= a-n n) (= a-A A)))
                  (=> (= acqTag 0)
                      (and (= a-n (+ n 1)) (= (select a-A n) (mk-ent relClo acqRes)))))))
(echo "@check obligation 2.7-acquire-registers-once-on-success-only unsat")
(check-sat)
(pop)
