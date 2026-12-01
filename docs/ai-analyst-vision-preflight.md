# Qualify vision for one deployed build

Keep the service private until both the gateway probe and the in-app Assistant image-tool test pass. The non-streaming probe below bootstraps the build-bound receipt; it does not qualify Pi's streaming tool-result path on its own. A screenshot-only proof, a test-double response, and a previous build's receipt cannot qualify the live provider. This is a manual operator approval; the attestation command does not contact the provider or authenticate the evidence producer.

## 1. Collect live evidence

In the built checkout, export `NEXT_PUBLIC_SOURCE_URL` for the exact public fork SHA and load the same server settings as the deployed service (`AI_PROVIDER`, `AI_MODEL`, `AI_BASE_URL`, `AI_EGRESS_ORIGINS`, `AI_REASONING_LEVEL`). Supply the provider key through the secret store, never in a command argument or evidence file. Record `.next/BUILD_ID` and `sha256sum generated/analyst-image-policy.json`.

Using an approved metered client, send only known synthetic PNG panels to the configured HTTPS gateway. Use the same endpoint, model, reasoning and request/response format as [the background vision worker](../src/lib/ai/assistant/analyst/render-queue/inspection-provider.ts): a non-streaming `POST` to `<AI_BASE_URL>/chat/completions`, no redirects, one choice, `max_tokens: 8192`, alternating panel metadata and PNG data URLs, and the worker's system prompt. Include desktop and narrow panels and the largest expected batch (at most six PNGs, one MiB each and six MiB total). Enforce the worker's 60-second deadline and 128 KiB response limit. Check in advance what the gateway logs or retains and budget the probe.

Independently label visible conditions on the synthetic panels (for example an intentional clipped label and an unclipped control). Do not encode those labels in the metadata. Compare the actual result against those expectations and the [inspection contract](../src/lib/ai/assistant/analyst/render-queue/inspection-contract.ts). Require one observation per listed widget/panel and correct visual findings, not just valid JSON. Preserve private evidence of timing, cost/usage, response and challenge bytes/hashes. Do not proceed on timeout, invalid response, partial coverage, or a mismatched finding.

## 2. Review and provision the receipt

After reviewing the live result, save a private evidence JSON (not in the checkout). Include the following fields; obtain `configuration` with `node --input-type=module -e 'import {imageConfiguration} from "./src/lib/ai/image-capability.mjs"; console.log(JSON.stringify(imageConfiguration(process.env)))'`. It does not include the key.

| Field | Value |
| --- | --- |
| `schemaVersion` | `1` |
| `kind` | `reviewed-live-background-vision` |
| `outcome` | `passed` only after review |
| `configuration` | Exact object from the command above |
| `buildId`, `policySha256` | Exact build ID and packaged policy digest |
| `startedAt`, `completedAt` | Actual probe boundaries in Unix milliseconds |
| `challengeSha256`, `responseSha256` | SHA-256 of the retained synthetic challenge and actual response, respectively |

From the built checkout with those same environment variables (the key is not required by this command):

```sh
umask 077
install -d -m 700 "$HOME/umami-private"
receipt_dir=$(mktemp -d "$HOME/umami-private/vision.XXXXXXXX")
node scripts/ai/attest-vision.mjs --reviewed-live-evidence \
  /absolute/path/to/reviewed-evidence.json "$(realpath "$receipt_dir")/receipt.json"
```

The command checks the build, policy source and file hashes, effective settings, and evidence timestamps. Configure the two printed environment variables in the service supervisor, then start or restart the service. The receipt expires **24 hours after the probe started**. Renew before expiry and repeat whenever the build, model, endpoint or reasoning changes. Don't hand-edit or copy an old receipt to keep it valid.

## 3. Verify in the running app

In a private session, create a saved synthetic board with a visual detail (such as which of two labels is clipped at the narrow width) that the tester knows but the tool receipt and chat do not reveal. Ask the live Assistant to render and report that detail. Confirm the render tool returns image blocks to Pi in the same turn and the model correctly describes the visible detail using the chat request. A generic verdict or `rendered` status does not qualify vision. Reopen the chat and verify that the response, not the raw images, was persisted. Record the reviewed result and do not open the service if this live lane fails. For legacy background-only jobs, separately check that `inspected` and one stored inspection message appear. See [vision and legacy inspection](ai-analyst-visual-queue.md#vision-and-legacy-inspection).
