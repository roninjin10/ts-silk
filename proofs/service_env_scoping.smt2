; Theorem 3 -- Closed-world $AppEnv service global scoping.
;
; Spec: the Effect environment is a map Env : service -> value.
;   yield* Service                     reads Env[service]
;   Layer.succeed(Service, v)          Env[service] = v at program start
;   Effect.provideService(eff, S, v)   runs eff in Env[S := v]; the caller's
;                                      Env is unchanged afterwards, whether eff
;                                      succeeds or fails.
;
; Machine, transcribed from src/aot/compiler.silk:
;   Globals: 0 $err_tag, 1 $err_val, 2 $heap_ptr, 3 $scope_sp, then one global
;   per promoted service (serviceGlobal = GLOBAL_ENV_BASE + slot), then module
;   globals (moduleGlobal = GLOBAL_ENV_BASE + serviceCount + slot).
;   Layer.succeed       the service global's constant initializer
;   yield* Service      global.get serviceGlobal(slot)
;   emitProvideService  <value>
;                       global.get g ; local.set saved ; global.set g
;                       block { eff }                  ; failure target
;                       local.get saved ; global.set g
;                       failCheck
;
; G is the whole Wasm global vector, so "restore leaves unrelated slots
; untouched" also covers $err_tag, $err_val, $heap_ptr, $scope_sp and module
; globals. Quantified facts are checked at Skolem slots q and m.
(set-option :produce-models true)
(define-sort Glob () (Array Int Int))
(define-sort Env () (Array Int Int))

; ABI constants pinned against src/aot/compiler.silk by verify.mjs.
(define-const GLOBAL_ERR_TAG Int 0)
(define-const GLOBAL_ERR_VAL Int 1)
(define-const GLOBAL_HEAP_PTR Int 2)
(define-const GLOBAL_SCOPE_SP Int 3)
(define-const GLOBAL_ENV_BASE Int 4)

(declare-const NSVC Int)   ; closed world: the number of promoted services
(define-fun valid ((s Int)) Bool (and (<= 0 s) (< s NSVC)))

; BEGIN service-global
(define-fun svc-global ((slot Int)) Int (+ GLOBAL_ENV_BASE slot))
; END service-global
(define-fun mod-global ((slot Int)) Int (+ GLOBAL_ENV_BASE NSVC slot))

; ---- emitProvideService ----------------------------------------------------
; `saved` is read before the override is written.
; BEGIN provide-save
(define-fun provide-saved ((G Glob) (s Int) (v Int)) Int (select G (svc-global s)))
; END provide-save

; BEGIN provide-set
(define-fun provide-enter ((G Glob) (s Int) (v Int)) Glob (store G (svc-global s) v))
; END provide-set

; The restore sits after the failure block: it runs on success and on failure.
; BEGIN provide-restore-paths
(define-fun provide-restores ((bodyTag Int)) Bool true)
; END provide-restore-paths

; BEGIN provide-restore
(define-fun provide-exit ((G Glob) (s Int) (saved Int)) Glob (store G (svc-global s) saved))
; END provide-restore

(define-fun provide-final ((Gb Glob) (s Int) (saved Int)) Glob
  (ite (provide-restores (select Gb GLOBAL_ERR_TAG)) (provide-exit Gb s saved) Gb))

; yield* Service
; BEGIN service-read
(define-fun svc-read ((G Glob) (slot Int)) Int (select G (svc-global slot)))
; END service-read

; Simulation relation at slot q: the service globals are the environment.
(define-fun rel-at ((G Glob) (E Env) (q Int)) Bool (= (select G (svc-global q)) (select E q)))

(declare-const G0 Glob)
(declare-const E0 Env)
(declare-const s Int)
(declare-const v Int)
(declare-const q Int)
(declare-const m Int)

; ---------------------------------------------------------------------------
; 3.1  Closed-world layout: a service global never aliases the error register,
; the heap pointer, the finalizer stack pointer, another service, or a module
; global.
; ---------------------------------------------------------------------------
(push)
(assert (and (valid s) (valid q) (<= 0 m)))
(echo "@check premise 3.1-service-globals-do-not-alias sat")
(check-sat)
(assert (not (and (distinct (svc-global s) GLOBAL_ERR_TAG GLOBAL_ERR_VAL GLOBAL_HEAP_PTR GLOBAL_SCOPE_SP)
                  (distinct (svc-global s) (mod-global m))
                  (= (= (svc-global s) (svc-global q)) (= s q)))))
(echo "@check obligation 3.1-service-globals-do-not-alias unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 3.2  Layer.succeed: the initializer makes yield* Service read v, and no
; other service's value depends on it.
; ---------------------------------------------------------------------------
(push)
(define-const Gl Glob (store G0 (svc-global s) v))
(assert (and (valid s) (valid q) (rel-at G0 E0 q)))
(echo "@check premise 3.2-layer-succeed-binds-one-slot sat")
(check-sat)
(assert (not (and (= (svc-read Gl s) v)
                  (rel-at Gl (store E0 s v) q)
                  (=> (not (= q s)) (= (svc-read Gl q) (svc-read G0 q))))))
(echo "@check obligation 3.2-layer-succeed-binds-one-slot unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 3.3  provideService entry: the body runs in Env[s := v]. Every other service
; slot, the error register, both stack pointers and module globals are
; untouched by the override.
; ---------------------------------------------------------------------------
(push)
(define-const Gin Glob (provide-enter G0 s v))
(assert (and (valid s) (valid q) (<= 0 m) (rel-at G0 E0 q)))
(echo "@check premise 3.3-provide-body-sees-override-only sat")
(check-sat)
(assert (not (and (rel-at Gin (store E0 s v) q)
                  (= (svc-read Gin s) v)
                  (=> (not (= q s)) (= (svc-read Gin q) (svc-read G0 q)))
                  (= (select Gin GLOBAL_ERR_TAG) (select G0 GLOBAL_ERR_TAG))
                  (= (select Gin GLOBAL_ERR_VAL) (select G0 GLOBAL_ERR_VAL))
                  (= (select Gin GLOBAL_HEAP_PTR) (select G0 GLOBAL_HEAP_PTR))
                  (= (select Gin GLOBAL_SCOPE_SP) (select G0 GLOBAL_SCOPE_SP))
                  (= (select Gin (mod-global m)) (select G0 (mod-global m))))))
(echo "@check obligation 3.3-provide-body-sees-override-only unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 3.4  provideService exit on BOTH paths. The body is any compiled effect: by
; induction it returns with every service global as it found it; it may write
; anything else (error register, heap, module globals). Then every service
; slot holds its exact prior value (q = s: the saved value; q != s: untouched),
; and the restore clobbers nothing the body produced, including a pending
; typed failure.
; ---------------------------------------------------------------------------
(push)
(declare-const Gb Glob)
(define-const saved Int (provide-saved G0 s v))
(define-const Gin Glob (provide-enter G0 s v))
(define-const Gf Glob (provide-final Gb s saved))
(assert (and (valid s) (valid q) (<= 0 m) (rel-at G0 E0 q)))
; Induction hypothesis for the body, at slots q and s.
(assert (= (select Gb (svc-global q)) (select Gin (svc-global q))))
(assert (= (select Gb (svc-global s)) (select Gin (svc-global s))))
(push)
(assert (and (= (select Gb GLOBAL_ERR_TAG) 0) (not (= v (select G0 (svc-global s))))))
(echo "@check premise 3.4-provide-normal-return sat")
(check-sat)
(pop)
(push)
(assert (and (not (= (select Gb GLOBAL_ERR_TAG) 0)) (not (= v (select G0 (svc-global s))))))
(echo "@check premise 3.4-provide-typed-failure sat")
(check-sat)
(pop)
(assert (not (and (= (select Gf (svc-global q)) (select G0 (svc-global q)))
                  (rel-at Gf E0 q)
                  (= (select Gf GLOBAL_ERR_TAG) (select Gb GLOBAL_ERR_TAG))
                  (= (select Gf GLOBAL_ERR_VAL) (select Gb GLOBAL_ERR_VAL))
                  (= (select Gf GLOBAL_HEAP_PTR) (select Gb GLOBAL_HEAP_PTR))
                  (= (select Gf GLOBAL_SCOPE_SP) (select Gb GLOBAL_SCOPE_SP))
                  (= (select Gf (mod-global m)) (select Gb (mod-global m))))))
(echo "@check obligation 3.4-provide-restores-on-both-paths unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 3.5  Nested provideService, fully concrete (no induction hypothesis):
;   provideService(                        ; outer: s1 := v1
;     gen { a = yield* provideService(     ; inner: s2 := v2
;             gen { r = yield* S3; <exit with tag tg, payload ev> }, S2, v2)
;           r2 = yield* S3 }, S1, v1)
; s1 = s2 (shadowing) and s1 != s2 are both covered, as are success (tg = 0)
; and typed failure (tg != 0). The whole global vector ends equal to the start
; vector except for the error register the leaf wrote.
; ---------------------------------------------------------------------------
(push)
(declare-const s1 Int)
(declare-const v1 Int)
(declare-const s2 Int)
(declare-const v2 Int)
(declare-const s3 Int)
(declare-const tg Int)
(declare-const ev Int)
(define-const sav1 Int (provide-saved G0 s1 v1))
(define-const G1 Glob (provide-enter G0 s1 v1))
(define-const sav2 Int (provide-saved G1 s2 v2))
(define-const G2 Glob (provide-enter G1 s2 v2))
(define-const rd Int (svc-read G2 s3))
(define-const G3 Glob (store (store G2 GLOBAL_ERR_VAL ev) GLOBAL_ERR_TAG tg))
(define-const G4 Glob (provide-final G3 s2 sav2))
(define-const rd2 Int (svc-read G4 s3))
(define-const G5 Glob (provide-final G4 s1 sav1))
(assert (and (valid s1) (valid s2) (valid s3)))
(push)
(assert (and (= s1 s2) (not (= v1 v2)) (not (= tg 0)) (not (= v1 (svc-read G0 s1)))))
(echo "@check premise 3.5-nested-shadowing-with-failure sat")
(check-sat)
(pop)
(push)
(assert (and (not (= s1 s2)) (= tg 0)))
(echo "@check premise 3.5-nested-distinct-slots-success sat")
(check-sat)
(pop)
(assert (not (and (= rd (ite (= s3 s2) v2 (ite (= s3 s1) v1 (svc-read G0 s3))))
                  (= rd2 (ite (= s3 s1) v1 (svc-read G0 s3)))
                  (= G5 (store (store G0 GLOBAL_ERR_VAL ev) GLOBAL_ERR_TAG tg)))))
(echo "@check obligation 3.5-nested-provide-restores-exact-prior-values unsat")
(check-sat)
(pop)
