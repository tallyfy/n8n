# What is on npm

Moved here word for word from `CLAUDE.md` on 2027-01-02, to keep that file short. Add the next reading at the end.

- **What is on npm**: `n8n-nodes-tallyfy@1.1.2`, published 2026-08-08 by CI with SLSA provenance —
  the first release this workflow has ever produced. Verify with
  `curl -s https://registry.npmjs.org/-/npm/v1/attestations/n8n-nodes-tallyfy@1.1.2 | jq '[.attestations[].predicateType]'`.
  Everything up to and including 1.1.1 was published by hand.
  Reading of 2026-10-29 (#65): npm's latest is `n8n-nodes-tallyfy@1.4.1`, published 2026-10-24T21:15Z.
  The releases after 1.1.2 are 1.1.3, 1.2.1, 1.3.0, 1.4.0 and 1.4.1, and 1.4.1 also carries both
  attestations. Read the current version with `npm view n8n-nodes-tallyfy version` and use it in the curl above.
  Reading of 2026-11-19 (#68, #69): npm's latest is `n8n-nodes-tallyfy@1.4.2`, published 2026-11-19T16:58Z
  by release run 44571758608 from tag `v1.4.2` (`9e73148c`), with both attestations. Its
  `dist/icons/tallyfy.svg` is the Tallyfy icon tile from #67 (sha256 `a863167a7cec4f6a...`).
  Reading of 2027-01-02 (#82): npm's latest is `n8n-nodes-tallyfy@1.4.3`, published 2027-01-02T12:14Z by
  release run 53295562101 from tag `v1.4.3` (`e79f1708`), with both attestations. That tag stands on the branch
  `release/1.4`, not on `main`, because `main` already had the changes of #74 and #76.
  Reading of 2027-01-02 (#86): npm's latest is `n8n-nodes-tallyfy@1.5.0`, published 2027-01-02T13:47Z by release run
  53305614622 from tag `v1.5.0` (`5d887c3c`), with both attestations and 23 files. The tag stands on `main` again.
