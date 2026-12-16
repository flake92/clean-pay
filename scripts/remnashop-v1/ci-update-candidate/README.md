# Reviewed RemnaShop update

A reviewed change to `candidate.json` in the migration branch starts GitHub Actions without requiring a mutable branch reference or a separate development computer. Leave `candidate` null until the official version is reviewed. To opt in, record a stable release tag, exact commit SHA, and the Alembic revision verified for that release. The job checks both pins against the official GitHub release and tag objects before any candidate checkout. It never uses a user-supplied repository or branch.

The regular evidence is the same disposable forward/no-op/restore rehearsal as the pinned baseline workflow. Read each artifact and independently compare OpenAPI and the changed CleanPay behavioral scenarios before announcing support. Even on green this workflow does not approve production or an arbitrary future version. It never uploads a raw database dump.
