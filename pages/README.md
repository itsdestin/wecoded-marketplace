# Public pages

Pages that people have shared with everyone live here, one folder per page:

```
pages/<id>/package.page   the page itself (one compressed file, made by YouCoded)
pages/<id>/meta.json      its name, description, version, content id, owner, what it connects to
```

`<id>` is the page's own id: a lowercase name, a dash, then six random letters or digits (for example
`money-3f9a2c`). Nothing else may live in a page's folder, and nothing else in this repository is changed by
a page submission.

## How a page gets here

YouCoded does it: the person presses Share, chooses "Everyone, in the marketplace", and the app opens a pull
request that adds or updates exactly those two files. `.github/workflows/pages-pr-check.yml` checks the
submission and leaves a comment with the result; **a person merges it** (automatic merging is switched off).
By hand is possible too: add the two files for one id in a pull request, with `meta.json` equal to what
`scripts/pages/validate-package.mjs` derives from the package.

## Who owns a page

Whoever **first merged** it, taken from this repository's merge history (the author of the pull request). It is
never read from the package, so a page cannot claim another person's name. Only that person's pull requests may
update the page; the check refuses anyone else.

## Taking a page down

The owner removes a page by deleting its folder (a pull request, or a revert of the commit that added it). There
is deliberately no "remove" button in the app. The listing disappears from the marketplace on the next catalog
run (a push that touches `pages/**` starts one straight away; otherwise it is hourly). Copies people already
added keep working.

## How the marketplace list is built

The pages list is a fifth source of the existing catalog (`scripts/catalog/sources/pages.mjs`, rules in
`docs/catalog.md`), not a second index. For each folder it re-validates the package and writes one row: id, name,
description, icon, owner, version, content id, the connections the page asks for, whether it carries programs,
the lowest app version, the pinned commit and the package's hash. The format has no preview picture and no
"what changed" notes, so rows have none. The Worker serves the rows at `GET /catalog/pages`.
