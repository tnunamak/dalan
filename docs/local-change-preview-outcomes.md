# Know what happened to local changes

Use a local attachment preview when the intended work exists only in your checkout. Pick specific relative files; use the published commit you want to compare against. The preview shows existing relative-path metadata and the number of changed entries selected and paths omitted. It does not show file contents or your checkout location.

```sh
dalan attachment preview --repo OWNER/REPO --base PUBLISHED_COMMIT_SHA --path FILE --json
```

Read the `guidance` field in the result:

- **Preview only:** Some changes were selected and nothing was omitted. Review the selection locally.
- **Empty selection:** No changed entries were selected. A path may be unchanged or omitted. Review locally; a zero count does not prove the checkout is clean.
- **Partial selection:** The preview found changes and omitted some paths. Review the omissions locally. Do not broaden the selection to get around a policy exclusion.

Only changed entries and explicit omissions are counted, not every requested path. Nothing is uploaded, no job is submitted, and the worker gains no access. The manifest describes the preview; it is not permission to share its contents.

If an attempted attachment send returns `local_attachment_send_unavailable`, stop. No files were read or sent by that attempt, and it did not try ordinary submit. Do not replace it automatically with another route.

For a separate request you explicitly authorize, use an existing published commit and an eligible worker you have approved, or explicitly choose narrow text context allowed by your policy. See [local requester setup](local-agent-requester.md) for those separate paths.
