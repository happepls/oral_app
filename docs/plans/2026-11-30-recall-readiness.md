# Recall first-sentence readiness

On 2026-11-30, local production builds of `31ca90d` and the Recall changes
were served over loopback HTTP with gzip. Headless Chrome 158.0.8127.38 used a
390 × 844 viewport, 150 ms latency, 1.6 Mbps downstream and 750 kbps upstream.
Each observation started at document navigation to `/recall` and ended on the
first animation frame with the expected Japanese line visible at ≥ 50% opacity
and its preview button enabled. Playwright then tapped that button. A separate
timestamp recorded the native audio element's first `playing` event. Both
durations below are measured from navigation and include application bootstrap.

| Material path | Baseline ready | Candidate ready | Baseline playing | Candidate playing |
| --- | ---: | ---: | ---: | ---: |
| Cold page and generated material | 3,267 ms | 3,099 ms | 3,612 ms | 3,437 ms |
| Warm browser cache and cached material | 1,280 ms | 1,076 ms | 1,617 ms | 1,390 ms |
| Cold page with slow fallback translations | 3,868 ms | 2,593 ms | 4,166 ms | 2,905 ms |

Each value is the median of three independent runs. Local raw samples and the
measurement script are in `quality/artifacts/recall-readiness-2026-11-30/`.

Both builds received identical synthetic HTTP responses. Daily state had a
170 ms service delay and the active goal had a 220 ms delay. Generation took
800 ms on the cold path. The cache-hit response took 25 ms after a warm-up
navigation in the same browser context. The fallback case returned empty
generated material after 25 ms, then took 50 ms to translate the first line
and 1,200 ms per remaining line. Each cold run used a fresh browser context.
The preview endpoint verified the posted text against the visible sentence and
returned a 0.5-second PCM WAV after 180 ms. Chrome decoded and played the blob.

The browser timing measures the client dependency chain with controlled
provider delays. Real production mobile playback, microphone capture and
provider latency require a separate post-release check.
