# Administrative adapter for the existing central production runtime

Prepared on `b58545661b39852025b6ecb11b2c2596cfab3a22`, the reconstruction of published production overlays. The main, WhatsApp provider manager, human configuration service and WWEBJS before-build hashes were checked against the host on 16 November 2026. The already-published typed parameter catalog/targets from `6c89de2` are included as source dependencies and must compile to their existing host bytes. No tenant-sql module, Prisma replacement, worker, send path or queue implementation is imported from homolog.

The signed administration route uses the same protocol/catalog/transactional receipt implementation as homolog. It is mounted before the public BI/Odim profile; only its fully signed internal handler is handled there. Public route guards remain unchanged. Explicit channel and human-configuration apply also call `assertOdimChannelAllowed`, so an administrator cannot reactivate a channel blocked by the productive legacy profile.

The new finite administrative log reader uses the owning log service's existing configuration validator and MySQL helper. It has one connection, no implicit fallback and explicit shutdown. The productive log writer is not replaced: its source/build differed from the reconstruction and is deliberately excluded from the patch.

This source port does not enable administrative keys, create SQL receipts, alter parameters, restart processes or provision tenants. The central WhatsApp receipt migration must be preflighted/applied to its actual database before auditable writes can succeed. The log database and `(instance,created_at,id)` index require their own actual preflight. Keep a missing source unavailable rather than fabricating schemas or receipt outcomes.

Installation must validate hashes and process identity, take backups and durable intent, share deployment/service locks, and restart only the intended existing process once. Unknown effects are not retried automatically. The parent control-plane release remains responsible for authorization, proxy isolation, production versus homolog keys and final deployment approval/activation.
