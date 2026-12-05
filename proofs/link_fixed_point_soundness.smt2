; Theorem 4 -- Stage 2 Link: errSet bitmask fixed-point soundness and the two
; optimizations that consume it.
;
; Static side, transcribed from src/aot/facts.silk and src/aot/compiler.silk:
;   tagBit(id)       0 for id 0, else 1 << (id > 64 ? 63 : id - 1)
;   summarizeFail    errSet[f] |= tagBit(tag) & errPass
;   I_CATCH_TAG      errPass for the operand = errPass & ~tagBit(tag), only when
;                    tag != 0 && tag <= 63 (ids >= 64 share bit 63)
;   link()           for each edge: errSet[caller] |= errSet[callee] & edge.errPass
;                    until no edge changes anything; canFail = errSet != 0
;   emitDirectCall   emits failCheck only when canFail(callee)
;   emitCatch        dead handler when (tag == 0 && errSet == 0) or
;                    (tag != 0 && tag <= 63 && (errSet & tagBit(tag)) == 0);
;                    no failCheck after the handler when tag != 0 && tag <= 63
;                    && (errSet & ~tagBit(tag)) == 0
;
; Dynamic side: tag rt (1..N) ESCAPES function f when either
;   (base) f raises rt at a site no enclosing handler of f catches, or
;   (step) f calls g on an edge, rt escapes g, and no handler of f enclosing
;          that call catches rt.
; "Escapes" is the least fixed point of these two rules, so soundness
;     rt escapes f  ==>  bit tagBit(rt) is set in errSet[f]
; is proved by induction on the derivation: 4.1 shows the errPass mask
; over-approximates "no enclosing handler catches rt", 4.2 discharges the base
; and step rules for any post-fixed point, 4.3 shows link() returns one.
; 4.4-4.6 then prove each elision equivalent to the unoptimized code.
(set-option :produce-models true)
(define-sort I32 () (_ BitVec 32))
(define-sort Mask () (_ BitVec 64))
(define-const NONE Mask #x0000000000000000)
(define-const MASK_ALL Mask #xFFFFFFFFFFFFFFFF)
(define-const OK I32 #x00000000)

; BEGIN tag-bit
(define-fun tagBit ((id I32)) Mask
  (ite (= id OK) NONE
       (bvshl #x0000000000000001
              ((_ zero_extend 32) (ite (bvugt id #x00000040) #x0000003F (bvsub id #x00000001))))))
; END tag-bit
(define-fun has ((set Mask) (id I32)) Bool (not (= (bvand set (tagBit id)) NONE)))
(define-fun subset ((a Mask) (b Mask)) Bool (= (bvand a (bvnot b)) NONE))

; ---- Stage 1 / Stage 2 -----------------------------------------------------
; BEGIN catch-mask
(define-fun catch-mask ((pass Mask) (tagId I32)) Mask
  (ite (and (not (= tagId OK)) (bvule tagId #x0000003F))
       (bvand pass (bvxor (tagBit tagId) MASK_ALL))
       pass))
; END catch-mask

; BEGIN local-raise
(define-fun local-step ((cur Mask) (tagId I32) (pass Mask)) Mask
  (bvor cur (bvand (tagBit tagId) pass)))
; END local-raise

; BEGIN link-transfer
(define-fun link-step ((caller Mask) (callee Mask) (pass Mask)) Mask
  (bvor caller (bvand callee pass)))
; END link-transfer
; `err != fns[caller].errSet` is false for this edge.
(define-fun edge-stable ((caller Mask) (callee Mask) (pass Mask)) Bool
  (= (link-step caller callee pass) caller))

; ---- Stage 4 consumers -----------------------------------------------------
; BEGIN call-check
(define-fun call-emits-check ((errSet Mask)) Bool (not (= errSet NONE)))
; END call-check

; BEGIN dead-catch
(define-fun catch-is-dead ((tagId I32) (errSet Mask)) Bool
  (or (and (= tagId OK) (= errSet NONE))
      (and (not (= tagId OK)) (bvule tagId #x0000003F)
           (= (bvand errSet (tagBit tagId)) NONE))))
; END dead-catch

; BEGIN sole-tag
(define-fun others-cannot-escape ((tagId I32) (errSet Mask)) Bool
  (and (not (= tagId OK)) (bvule tagId #x0000003F)
       (= (bvand errSet (bvxor (tagBit tagId) MASK_ALL)) NONE)))
; END sole-tag

; Unoptimized catch condition (Theorem 1, catch-hit).
(define-fun catch-hit ((tagId I32) (rt I32)) Bool
  (ite (= tagId OK) (not (= rt OK)) (= rt tagId)))

(declare-const rt I32)        ; a runtime $err_tag value
(declare-const tagId I32)     ; a catchTag literal's id (0 = catchAll)
(declare-const pass Mask)
(declare-const cur Mask)
(declare-const fin Mask)      ; errSet[f] at the fixed point
(declare-const errF Mask)     ; errSet[caller]
(declare-const errG Mask)     ; errSet[callee]

; ---------------------------------------------------------------------------
; 4.0  Sanity vector from the compiler's own Link test: c raises tags 1 and 2,
; mid calls c, catchTag(mid, tag 1) leaves {2}, catchAll(mid) leaves {}.
; ---------------------------------------------------------------------------
(push)
(define-const c-set Mask (local-step (local-step NONE #x00000001 MASK_ALL) #x00000002 MASK_ALL))
(define-const mid-set Mask (link-step NONE c-set MASK_ALL))
(echo "@check sanity 4.0-link-test-vector sat")
(check-sat)
(assert (not (and (= c-set #x0000000000000003)
                  (= mid-set #x0000000000000003)
                  (= (link-step NONE mid-set (catch-mask MASK_ALL #x00000001)) #x0000000000000002)
                  (= (link-step NONE mid-set NONE) NONE)
                  (edge-stable mid-set c-set MASK_ALL))))
(echo "@check obligation 4.0-link-test-vector unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 4.1  The errPass mask over-approximates "no enclosing handler catches rt".
; Induction over the stack of enclosing handlers: MASK_ALL at the function
; root has every tag; passing under catchTag(tagId) keeps every tag except
; tagId itself. (catchAll and try/catch use mask 0: nothing escapes them.)
; ---------------------------------------------------------------------------
(push)
(assert (and (not (= rt OK)) (has pass rt) (not (= rt tagId))))
(echo "@check premise 4.1-errPass-mask-keeps-uncaught-tags sat")
(check-sat)
(assert (not (and (has MASK_ALL rt)
                  (has (catch-mask pass tagId) rt)
                  (subset (catch-mask pass tagId) pass))))
(echo "@check obligation 4.1-errPass-mask-keeps-uncaught-tags unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 4.2a  Soundness, base rule: f raises rt at a site rt escapes from. Stage 1
; ORs the bit in, and every later write only grows errSet (4.3), so the fixed
; point contains what local-step produced.
; ---------------------------------------------------------------------------
(push)
(assert (and (not (= rt OK)) (has pass rt) (subset (local-step cur rt pass) fin)))
(echo "@check premise 4.2a-local-raise-is-in-errSet sat")
(check-sat)
(assert (not (has fin rt)))
(echo "@check obligation 4.2a-local-raise-is-in-errSet unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 4.2b  Soundness, base rule for an untagged raise (a rethrown catch binding or
; a struct whose `_tag` field holds the id): Stage 1 ORs MASK_ALL & errPass.
; ---------------------------------------------------------------------------
(push)
(assert (and (not (= rt OK)) (has pass rt) (subset (bvor cur (bvand MASK_ALL pass)) fin)))
(echo "@check premise 4.2b-untagged-raise-is-in-errSet sat")
(check-sat)
(assert (not (has fin rt)))
(echo "@check obligation 4.2b-untagged-raise-is-in-errSet unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 4.2c  Soundness, step rule: rt escapes callee g (induction hypothesis: its
; bit is in errSet[g]), passes the call edge, and the edge is stable.
; ---------------------------------------------------------------------------
(push)
(assert (and (not (= rt OK)) (has errG rt) (has pass rt) (edge-stable errF errG pass)))
(echo "@check premise 4.2c-call-edge-propagates-to-caller sat")
(check-sat)
(assert (not (has errF rt)))
(echo "@check obligation 4.2c-call-edge-propagates-to-caller unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 4.3  link() returns a post-fixed point that contains Stage 1's local raises:
; every write is inflationary, and the loop exits only when every edge is
; stable, which is the per-edge inclusion errSet[callee] & errPass <= errSet[caller].
; ---------------------------------------------------------------------------
(push)
(echo "@check premise 4.3-link-is-inflationary-and-exits-at-post-fixed-point sat")
(check-sat)
(assert (not (and (subset errF (link-step errF errG pass))
                  (subset cur (local-step cur rt pass))
                  (subset (bvand (tagBit rt) pass) (local-step cur rt pass))
                  (= (edge-stable errF errG pass) (subset (bvand errG pass) errF))
                  (edge-stable (link-step errF errG pass) errG pass))))
(echo "@check obligation 4.3-link-is-inflationary-and-exits-at-post-fixed-point unsat")
(check-sat)
(pop)

; The soundness theorem (4.1-4.3) applied to a callee whose errSet is errG:
; whatever $err_tag the call leaves, if it is nonzero its bit is in errG.
(define-fun sound ((errSet Mask) (tag I32)) Bool (=> (not (= tag OK)) (has errSet tag)))

; ---------------------------------------------------------------------------
; 4.4  Eliding the $err_tag check after a call when errSet[callee] == 0 never
; misses a failure: the emitted code propagates exactly when the always-check
; code would.
; ---------------------------------------------------------------------------
(push)
(assert (sound errG rt))
(push)
(assert (= errG NONE))
(echo "@check premise 4.4-elided-call-check sat")
(check-sat)
(pop)
(push)
(assert (not (= rt OK)))
(echo "@check premise 4.4-kept-call-check sat")
(check-sat)
(pop)
(define-const ref-propagates Bool (not (= rt OK)))
(define-const emitted-propagates Bool (and (call-emits-check errG) (not (= rt OK))))
(assert (not (= emitted-propagates ref-propagates)))
(echo "@check obligation 4.4-elided-check-never-misses-a-failure unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 4.5  Dead catchTag / catchAll elimination: when the handler is dropped, the
; unoptimized catch would never have entered it.
; ---------------------------------------------------------------------------
(push)
(assert (sound errG rt))
(push)
(assert (and (catch-is-dead tagId errG) (not (= tagId OK)) (not (= rt OK))))
(echo "@check premise 4.5-dead-catchTag-with-other-failure-pending sat")
(check-sat)
(pop)
(push)
(assert (and (catch-is-dead tagId errG) (= tagId OK)))
(echo "@check premise 4.5-dead-catchAll sat")
(check-sat)
(pop)
(define-const ref-handler-runs Bool (catch-hit tagId rt))
(define-const emitted-handler-runs Bool (and (not (catch-is-dead tagId errG)) (catch-hit tagId rt)))
(assert (not (= emitted-handler-runs ref-handler-runs)))
(echo "@check obligation 4.5-dead-catch-elimination-is-sound unsat")
(check-sat)
(pop)

; ---------------------------------------------------------------------------
; 4.6  Sole-tag elision: when the handled tag is the only one the callee can
; raise, the failCheck after the catch is dropped. The unoptimized check would
; never have fired: no other tag can be pending.
; ---------------------------------------------------------------------------
(push)
(assert (sound errG rt))
(push)
(assert (and (others-cannot-escape tagId errG) (not (= rt OK))))
(echo "@check premise 4.6-sole-tag-elision sat")
(check-sat)
(pop)
(define-const ref-check-fires Bool (and (not (= rt OK)) (not (catch-hit tagId rt))))
(define-const emitted-check-fires Bool (and (not (others-cannot-escape tagId errG)) ref-check-fires))
(assert (not (= emitted-check-fires ref-check-fires)))
(echo "@check obligation 4.6-sole-tag-elision-is-sound unsat")
(check-sat)
(pop)
