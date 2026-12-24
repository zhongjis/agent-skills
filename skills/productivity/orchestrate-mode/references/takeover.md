# Take over inactive work

Resume the original conversation for ordinary recovery. Use takeover only when the user wants a different conversation to own unfinished work.

1. Never transfer active work, even with approval. Do not stop workers, clear holds or close assignments to make a transfer eligible.
2. From the intended destination run `orch epic takeover <epic> --json`. Show the user the source, destination, remaining work, task authority and destination settings. Explain that the source loses control but retains history.
3. Wait for explicit approval of that preview. Only then run `orch epic takeover <epic> --approve <digest>` using that preview’s approval value. Never change owner metadata directly.
4. A changed preview requires renewed approval. If the write is uncertain, inspect history and ownership before doing anything else. Verify the destination with `orch epic status --live` and preserve recorded task modes.
