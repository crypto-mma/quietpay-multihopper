# Moving the payout ledger to Postgres

[`BatchStore`](../packages/payout-core/src/server/batch-store.ts#L47) is the only thing the payout service knows about storage. Today one class implements it: [`Ledger`](../packages/payout-core/src/server/ledger.ts#L11), an append-only file for one process. **No Postgres class exists yet.** This page fixes the rules it has to follow. The SQL below was run once in PGlite, an embedded Postgres, not on a hosted database.

## Rules

1. An `external_id` is held while any payout that contains it is paid, running, unknown or under review. At most one payout may take a held id, across all server processes.
2. `reserve` checks and writes in one transaction. It either stores the whole batch or throws `DuplicatePayoutError` and stores nothing.
3. `update` reads and writes the batch while its row is locked, so two webhooks cannot overwrite each other.
4. The call to MultiHopper happens after `reserve` has committed, never inside the transaction.

[`describeBatchStore`](../packages/payout-core/test/batch-store.contract.ts#L33) tests these rules. A new implementation passes the same function before it is used.

## Tables

```sql
create table payout_batches (
  batch_ref   text primary key,
  transfer_id text unique,
  created_at  timestamptz not null,
  body        jsonb not null
);

create table payout_ids (
  external_id text not null,
  batch_ref   text not null references payout_batches,
  held        boolean not null,
  primary key (external_id, batch_ref)
);

create unique index one_holder_per_external_id on payout_ids (external_id) where held;
```

`body` is the whole `LedgerBatch`, including the payment instructions and fees. `transfer_id` and `held` are copies that the database can enforce. `held` is always `!canPayAgain(batch)`.

The ids of a rejected payout stay in `payout_ids` with `held = false`, because `previousAttempts` counts them.

## reserve

```sql
begin;
insert into payout_batches (batch_ref, transfer_id, created_at, body) values ($1, null, $2, $3);
insert into payout_ids (external_id, batch_ref, held)
  select id, $1, true from unnest($4::text[]) as id order by id;
commit;
```

If two servers reserve the same id at once, the second insert waits for the first transaction and then fails with `23505` on `one_holder_per_external_id`. Roll back, read the held ids and throw `DuplicatePayoutError`. The ids are inserted in order so that two files with the same ids cannot deadlock.

## update

```sql
begin;
select body from payout_batches where batch_ref = $1 for update;
-- run change(body) in the server, then:
update payout_batches set body = $2, transfer_id = $3 where batch_ref = $1;
update payout_ids set held = $4 where batch_ref = $1;
commit;
```

One case needs a decision by a person. A payout was recorded as not created, its ids were freed and used again, and then its transfer appears after all. Setting `held = true` fails with `23505`, because another payout holds the ids. Do not drop that error: save the body with `needsReview` set, leave `held = false`, and alert someone, because both payouts may pay.
