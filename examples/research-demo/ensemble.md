---
id: ensemble
title: Ensemble of detectors
parent: which-approach
kind: option
status: chosen
summary: Alert only when two independent detectors agree.
created: 2026-11-26T09:02:00
---
### Hypothesis
Requiring two independent detectors to agree before alerting removes most false positives, because their errors are mostly uncorrelated.

### For / Against
For: reuses the detectors we already run; no new labels needed.
Against: doubles compute and may delay alerts on slow-building anomalies.

### Cheapest test
Replay last month's alerts and keep only those both detectors flagged. Count the incidents that survive.

### State of play
Tried: AND-vote of the z-score and isolation-forest detectors on last month's data.
Learned: false positives fell by about 55% and no known incident was lost.
Dead ends: a three-way vote added latency with little extra gain.
Next: run it in shadow mode for a week on live traffic.

## Notes
