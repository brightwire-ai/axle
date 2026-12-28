# Software Factory rollback

`softwareFactory.enabled` and each phase flag default false. Rollback is the flags set false in fleet hub values. This is not a spoke module toggle.

Written records stay, because the record is append-only. Setting the flags false does not remove or rewrite them.

The rollback sentence is in the [Software Factory module PRD](../prd/software-factory-module-prd.md#3-architecture). How the same controls apply to platform maintenance is in [Software Factory for platform maintenance](../maintainers/software-factory-maintenance.md).
