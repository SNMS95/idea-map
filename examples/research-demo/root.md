---
id: root
title: Reduce false positives in anomaly detection
parent: 
kind: topic
status: open
summary: Cut the alert noise without missing real incidents.
created: 2026-11-26T09:00:00
---
### Problem
The detector flags too many harmless deviations, so on-call engineers stop trusting the alerts and real incidents wait in the queue.

### Constraints
Detection latency must stay under one minute. We can retrain nightly but cannot add labelling work beyond what the team already does.

### Solved when
The weekly share of alerts marked "not an incident" drops from about 40% to under 15%, with no drop in caught incidents.

## Notes
