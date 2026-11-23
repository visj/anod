import { describe, test, expect } from "#test-runner";
import { signal, root, batch, c } from "#anod";

describe("recover", () => {
    describe("root recovery", () => {
        test("swallows error when recover returns true", () => {
            let recovered = null;

            const r1 = root(r => {
                r.recover(err => {
                    recovered = err;
                    return true;
                });

                r.effect(c => {
                    throw new Error("boom");
                });
            });

            expect(recovered.type).toBe(2);
            expect(recovered.error).toBeInstanceOf(Error);
            expect(recovered.error.message).toBe("boom");
            r1.dispose();
        });

        test("propagates error when recover throws it", () => {
            let recovered = null;

            try {
                root(r => {
                    r.recover(err => {
                        recovered = err;
                        throw err;
                    });

                    r.effect(c => {
                        throw new Error("boom");
                    });
                });
                expect(true).toBe(false);
            } catch (e) {
                expect(e.error.message).toBe("boom");
            }

            expect(recovered.type).toBe(2);
            expect(recovered.error).toBeInstanceOf(Error);
        });

        test("propagates error when no recover is registered", () => {
            try {
                root(r => {
                    r.effect(c => {
                        throw new Error("unhandled");
                    });
                });
                expect(true).toBe(false);
            } catch (e) {
                expect(e.type).toBe(2);
                expect(e.error.message).toBe("unhandled");
            }
        });
    });

    describe("multiple handlers", () => {
        test("stops bubbling when first handler returns true", () => {
            let calls = [];

            const r1 = root(r => {
                r.recover(err => {
                    calls.push("first");
                    return true;
                });
                r.recover(err => {
                    calls.push("second");
                    return true;
                });

                r.effect(c => {
                    throw new Error("boom");
                });
            });

            expect(calls).toEqual(["first"]);
            r1.dispose();
        });

        test("tries second handler when first throws", () => {
            let calls = [];

            const r1 = root(r => {
                r.recover(err => {
                    calls.push("first");
                    throw err;
                });
                r.recover(err => {
                    calls.push("second");
                    return true;
                });

                r.effect(c => {
                    throw new Error("boom");
                });
            });

            expect(calls).toEqual(["first", "second"]);
            r1.dispose();
        });
    });

    describe("compute error to effect", () => {
        test("recovers when effect throws on errored compute value", () => {
            let recovered = null;
            const s1 = signal(0);

            const r1 = root(r => {
                r.recover(err => {
                    recovered = err;
                    return true;
                });

                r.effect(c => {
                    if (c.val(s1) > 0) {
                        throw new Error("compute error");
                    }
                });
            });

            expect(recovered).toBeNull();
            c.set(s1, 1);
            expect(recovered.type).toBe(2);
            expect(recovered.error).toBeInstanceOf(Error);
            expect(recovered.error.message).toBe("compute error");
            r1.dispose();
        });
    });

    describe("nested scope recovery", () => {
        test("inner scope handles error without reaching outer", () => {
            let innerCalled = false;
            let outerCalled = false;

            const r1 = root(r => {
                r.recover(() => {
                    outerCalled = true;
                    return true;
                });

                r.effect(c => {
                    c.recover(() => {
                        innerCalled = true;
                        return true;
                    });

                    c.effect(c2 => {
                        throw new Error("inner error");
                    });
                });
            });

            expect(innerCalled).toBe(true);
            expect(outerCalled).toBe(false);
            r1.dispose();
        });

        test("bubbles to outer when inner throws", () => {
            let innerCalled = false;
            let outerCalled = false;

            const r1 = root(r => {
                r.recover(() => {
                    outerCalled = true;
                    return true;
                });

                r.effect(c => {
                    c.recover((err) => {
                        innerCalled = true;
                        throw err;
                    });

                    c.effect(c2 => {
                        throw new Error("bubble up");
                    });
                });
            });

            expect(innerCalled).toBe(true);
            expect(outerCalled).toBe(true);
            r1.dispose();
        });
    });

    describe("effect disposal", () => {
        test("errored effect is disposed even when recovered", () => {
            const s1 = signal(0);
            let runs = 0;

            const r1 = root(r => {
                r.recover(() => true);

                r.effect(c => {
                    runs++;
                    if (c.val(s1) > 0) {
                        throw new Error("boom");
                    }
                });
            });

            expect(runs).toBe(1);
            c.set(s1, 1);
            expect(runs).toBe(2); // "Effect ran once more before dying"

            c.set(s1, 2);
            expect(runs).toBe(2); // "Effect should not run after disposal"
            r1.dispose();
        });
    });

    describe("batch recovery", () => {
        test("recovers error during batch and completes normally", () => {
            const s1 = signal(false);
            const s2 = signal(1);
            let recovered = null;
            let s2val = 0;

            const r1 = root(r => {
                r.recover(err => {
                    recovered = err;
                    return true;
                });

                r.effect(c => {
                    if (c.val(s1)) {
                        throw new Error("batch error");
                    }
                });

                r.effect(c => {
                    s2val = c.val(s2);
                });
            });

            batch(() => {
                c.set(s1, true);
                c.set(s2, 42);
            });

            expect(recovered.type).toBe(2);
            expect(recovered.error).toBeInstanceOf(Error);
            expect(recovered.error.message).toBe("batch error");
            expect(s2val).toBe(42); // "Other effects in the batch should still run"
            r1.dispose();
        });
    });

    describe("recovery on triggered update", () => {
        test("recovers error triggered by signal change", () => {
            const s1 = signal(false);
            let recovered = null;

            const r1 = root(r => {
                r.recover(err => {
                    recovered = err;
                    return true;
                });

                r.effect(c => {
                    if (c.val(s1)) {
                        throw new Error("triggered");
                    }
                });
            });

            expect(recovered).toBeNull();
            c.set(s1, true);
            expect(recovered.type).toBe(2);
            expect(recovered.error).toBeInstanceOf(Error);
            expect(recovered.error.message).toBe("triggered");
            r1.dispose();
        });
    });

    describe("recover re-registration", () => {
        test("old recover handler is cleared on effect re-run", () => {
            const s1 = signal(0);
            let handlerVersion = 0;
            let recoveredVersion = -1;

            const r1 = root(r => {
                r.effect(c => {
                    let version = c.val(s1);
                    handlerVersion = version;

                    c.recover(err => {
                        recoveredVersion = version;
                        return true;
                    });

                    if (version > 1) {
                        c.effect(c2 => {
                            throw new Error("fail");
                        });
                    }
                });
            });

            c.set(s1, 1);
            expect(handlerVersion).toBe(1);

            c.set(s1, 2);
            expect(recoveredVersion).toBe(2); // "Should use the fresh handler, not the stale one"
            r1.dispose();
        });
    });

    describe("dispose clears recover", () => {
        test("dispose nullifies recover handlers", () => {
            const s1 = signal(0);
            let recovered = false;

            const r1 = root(r => {
                r.recover(() => {
                    recovered = true;
                    return true;
                });
            });

            r1.dispose();
            // After dispose, the root's recover should be cleaned up
            // We verify by checking that creating effects outside the disposed root
            // that throw will not be caught
            try {
                root(r => {
                    r.effect(c => {
                        throw new Error("after dispose");
                    });
                });
                expect(true).toBe(false);
            } catch (e) {
                expect(e.type).toBe(2);
                expect(e.error.message).toBe("after dispose");
            }

            expect(recovered).toBe(false);
        });
    });

    describe("recover handlers in one list with the cleanups and finalizers", () => {
        test("a cleanup that throws at the re-run goes to its run's handler, registered after it", () => {
            const s = signal(0);
            const log = [];
            root(r => {
                r.effect(c => {
                    const v = c.val(s);
                    c.cleanup(() => {
                        if (v === 0) {
                            throw "c0";
                        }
                        log.push("clean" + v);
                    });
                    c.recover(err => { log.push("rec" + v + ":" + err.error); });
                    log.push("run" + v);
                });
            });
            c.set(s, 1);
            c.set(s, 2);
            expect(log).toEqual(["run0", "rec0:c0", "run1", "clean1", "run2"]);
        });

        test("finalizers run at the run's end; its cleanups and handler stay for the re-run", () => {
            const s = signal(0);
            const log = [];
            root(r => {
                r.effect(c => {
                    const v = c.val(s);
                    c.recover(err => { log.push("rec" + v + ":" + err.error); });
                    c.cleanup(() => {
                        log.push("clean" + v);
                        if (v === 1) {
                            throw "boom";
                        }
                    });
                    c.finalize(() => { log.push("fin" + v); });
                    log.push("run" + v);
                });
            });
            c.set(s, 1);
            c.set(s, 2);
            expect(log).toEqual([
                "run0", "fin0",
                "clean0", "run1", "fin1",
                "clean1", "rec1:boom", "run2", "fin2"
            ]);
        });

        test("a single recover handler is not run as a cleanup", () => {
            const s = signal(0);
            let calls = 0;
            root(r => {
                r.effect(c => {
                    c.val(s);
                    c.recover(() => { calls++; });
                });
            });
            c.set(s, 1);
            c.set(s, 2);
            expect(calls).toBe(0);
        });

        test("a root's handler takes what its cleanup throws at disposal", () => {
            const log = [];
            const r1 = root(r => {
                r.cleanup(() => { throw "c"; });
                r.recover(err => { log.push("rec:" + err.error); });
            });
            r1.dispose();
            expect(log).toEqual(["rec:c"]);
        });

        test("a creation error its owner declined is not asked about again, with a cleanup before the handler", () => {
            const log = [];
            let thrown = null;
            try {
                root(r => {
                    r.effect(c => {
                        c.cleanup(() => { log.push("clean"); });
                        c.recover(err => {
                            log.push("rec:" + err.error.message);
                            throw err;
                        });
                        c.effect(() => { throw new Error("boom"); });
                    });
                });
            } catch (err) {
                thrown = err;
            }
            expect(log).toEqual(["rec:boom", "clean"]);
            expect(thrown.error.message).toBe("boom");
        });
    });
});
