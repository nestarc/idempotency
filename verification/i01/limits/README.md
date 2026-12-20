# I01-10 · Bounded manual renewal

Six PostgreSQL tickets shared the [I01-9 protocol](../renewal/README.md)
between two HTTP processes. Three replacements committed. Two tickets
entered a limit hold, three reached the deadline, and one completed on
the last valid round. The observer found one effect in total.

The [policy](actions.mjs) fixes a nonnegative replacement cap and an
absolute database deadline at manual enrollment. This clock covers the
whole manual phase. The previous automatic read budget remains terminal.
The initial proposal is free. Append-only round history charges a slot
only when a replacement commits. The ticket lock orders all decisions.
An exhausted ticket may finish its last valid round. An eligible request
for another round enters permanent manual hold. A deadline check after
waits rolls tentative work back to a savepoint and commits only the hold.
The cutoff is the final database check. Commit and delivery can be later.

The [test](postgres.integration.mjs) covers six blocked contenders, eight
concurrent requests at exhaustion, a zero cap, real action expiry, grant
withdrawal and reissue, a deadline during publication and after a tentative
effect, and four application SIGKILLs. Restart or the next request can
settle an overdue case. A future sweep or request is needed for idle cases.
A hold stops this manual path. It cannot cancel a separately authorized
original. No administrator override or external notification is implemented.

[Limits.antt](Limits.antt) proves conservation, the cap, deadline identity,
both hold transitions, terminal persistence, single completion and final
round success. The model accepts eligible replacement and timeout events
after the host checks authorization and the clock. The observer compares
the original timestamp at database precision before projecting it to one
symbol. AnTT matched 13 snapshots and rejected four altered observations.

Use the [I01-9 prerequisites](../renewal/README.md#reproduce) from the
Idempotency root.

```sh
node verification/i01/limits/verify.mjs
sh verification/i01/postgres/run.sh --limits
```
