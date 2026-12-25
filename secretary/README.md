# Secretary

Optional cross-project assistant plugin (`secretary`) that enables Mira's Secretary coordination features:

- **Cross-project coordination**: Inspects visible project sessions, dispatches follow-up tasks under your approval rules, tracks active goals, and sends structured progress updates.
- **Safe to toggle**: Disabling or uninstalling the plugin stops active Secretary turns, pauses Secretary schedules, and hides the Secretary autopilot driver without deleting past sessions, proposals, grants, or settings. Re-enabling restores everything as it was.
- **Scoped tools and approvals**: When enabled, Secretary only accesses visible projects and its dedicated tool allowlist, requiring your confirmation for unapproved actions while you are present.

## Requirements

Only Mira itself; the Secretary role is built into Mira Core.

## Settings

The plugin has no settings of its own.

## Install

```bash
mira plugin add imhuso/mira-plugins/secretary --enable
```

## CLI Commands

```bash
mira secretary status
mira secretary open
mira secretary board
mira secretary history
```
