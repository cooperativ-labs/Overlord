# ADR 0133: Workspace resource identity shared across linked projects

Date: 2026-12-11
Status: accepted
Supersedes: none
Contract impact: minor

## Context

Mission coo:1478 adds an announcement board where agents working in different
projects announce contract changes and claim version numbers and ADR numbers
before they merge. The board belongs to one repository and target branch, not
to one project: two projects that work on the same repository must reach the
same board.

Until now a repository existed only as a `project_resources` row, which is
scoped to one project. Two projects that link the same checkout each have an
unrelated row with its own ID. Nothing said that the two rows are the same
repository. Matching them by label, `resource_key`, checkout path or Git URL
would be unsafe:

- Keys and labels are free text chosen per project. Two unrelated
  repositories can both be called `app`.
- Checkout paths are per machine. The same path on two machines can hold
  different repositories, and one repository can live at different paths.
- A Git URL is a claim. It can name a fork, a mirror or a renamed repository.

The plan for coo:1478 asks for a workspace-wide resource ID, explicit project
linking and a safe backfill. Existing project keys, sources, target resolution
and launches must keep working.

## Decision

1. **New table `workspace_resources`.** One row is the workspace-wide
   identity of one repository or other resource. It holds a display label and,
   optionally, a verified provider repository ID (`provider`,
   `provider_repository_id`). There is at most one live identity per verified
   repository per workspace.
2. **`project_resources.workspace_resource_id`.** Each project resource links
   to one identity in its own workspace. Postgres enforces the workspace with a
   composite foreign key. SQLite cannot add one to an existing table, so insert
   and update triggers enforce it. A project links at most one live resource to
   each identity. Keys, labels, access modes, primary flags and sources stay on
   the project resource, and target resolution and launches do not read the
   link.
3. **New resources get their own identity.** Every writer (REST create,
   project creation, GitHub project initialization and the core service)
   assigns one when it inserts a resource. Rows written without one are given
   one lazily by readers that need it. The first assignment does not change the
   resource's `revision` or `updated_at`.
4. **Sharing is explicit or verified, never inferred.**
   - *Explicit link.* REST resource create and update accept
     `workspaceResourceId`. The identity must be live and in the project's
     workspace. At least one project already linked to it must be readable by
     the caller, under the token's project list. Otherwise the request answers
     404 `workspace_resource_not_found`, the same answer as an unknown ID, so
     the request cannot reveal another project's resources. The CLI exposes
     this as `--workspace-resource-id` on `add-cwd` and `add-url`.
   - *Verified match.* When the provider's API returned the repository ID for
     the repository that one of a resource's live `git` sources names, the
     resource records that ID on its identity. If another identity in the
     workspace already holds it, the resource joins that identity instead. For
     GitHub, this applies to the repository Overlord creates during project
     initialization and to the repository named by a project's GitHub link,
     matched by source URL.
   - Labels, keys, checkout paths and unverified URLs are never compared.
5. **Conflicts are refused.** A project cannot link two of its resources to
   one identity (409 `workspace_resource_already_linked`). Two identities
   verified as different repositories are never joined (409
   `workspace_resource_repository_mismatch`). The verified-match path skips
   these cases and leaves the resource unchanged.
6. **Leaving an identity.** When a resource is relinked, the identity it
   leaves is tombstoned once no live project resource links to it. If that
   identity carried a verified repository and the identity the resource joined
   has none, the repository moves to the joined identity.
7. **Backfill.** Migration `20261211120000_workspace_resources` gives every
   live project resource its own distinct identity, labelled from its label or
   key, without changing the resource's revision or timestamps. Tombstoned
   resources receive none. Existing registrations are never merged. Projects
   that share a repository can then be linked explicitly, or through a verified
   repository.
8. **REST surface.** `ProjectResourceDto.workspaceResourceId` (a UUID, or null
   for a row that has none yet). Optional `workspaceResourceId` on
   `CreateProjectResourceBody` and `UpdateProjectResourceBody`. OpenAPI 7.22.0.

## Consequences

- The announcement board (later slices of coo:1478) can scope posts to
  `(workspace_resource_id, target branch)`. A project's attached agents reach a
  board through their project's link to the identity.
- Linking is the one place a project gains a view into another project's
  repository identity. The link therefore requires read access to a project
  that is already linked. Opening another project's objectives still requires
  that project's own permissions.
- A repository registered separately in two projects before this change stays
  two identities until someone links it, or until a verified repository match
  joins them. The plan accepts this: distinct identities are safe, and a wrong
  merge would leak boards across unrelated repositories.
- There is no REST route to list or rename workspace resources. Clients find an
  identity through `workspaceResourceId` on a project's resources.

## Alternatives considered

- **Reuse `project_resources.id` across projects.** Rejected. The row also
  holds per-project configuration, and projects already have different keys
  and sources for the same repository.
- **Match by normalized Git remote URL.** Rejected as the sole signal. Forks,
  mirrors and renamed repositories make a URL an unverified claim. A URL is
  used only to tie a resource to a repository ID that the provider's API
  returned.
- **Portable repository file (for example in `.overlord/`).** Rejected. It
  needs repository write access, and a copied file can claim another
  repository's identity. The plan requires no portable file.
- **Make the column `NOT NULL`.** Not possible without rebuilding
  `project_resources` in SQLite, and every insert would have to change at once.
  Instead, every writer assigns an identity and readers assign one lazily.
