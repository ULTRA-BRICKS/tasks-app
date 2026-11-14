# Deployment

The active source is [Forgejo](https://git.hyperide.ai/ultrabricks/tasks-app).
Current canonical production URL: **https://tasks.glide.vc**.

The canonical application runs on bread through the NixOS Tasks module in
`hyperide/glide-infra`. Use that repository's `specs/tasks.md` and normal `glide deploy`
workflow for its pinned source, service configuration and deployment.

The [canonical writer handover](CANONICAL-ORIGIN-OPERATOR.md) governs the original
Linear writer's separate database and fence, source-identity migration and activation.
Its retired Vercel deployment is not a canonical release target. [Operations](OPERATIONS.md)
contains current release gates and historical storage records. The previous
GitHub-token/Actions publication instructions are retired; do not create a second publisher.

Production readiness is checked with `/api/ready`, separately from `/api/health`. A successful build or an HTTP 200 health response does not establish that the database and owner account are ready. No request or frontend build applies migrations automatically.

For Vercel Blob use `STORAGE_DRIVER=blob` and server-only `BLOB_READ_WRITE_TOKEN` from a private store. S3/R2 uses `STORAGE_DRIVER=s3` and the S3 settings from `.env.example`. Local disk storage is development-only.

The [September Vercel release report](RELEASE-2026-09-12.md) records that historical deployment.
