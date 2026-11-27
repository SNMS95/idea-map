---
id: calibration
title: Per-service calibration
parent: which-approach
kind: option
status: open
summary: Calibrate scores per service so one threshold fits all.
created: 2026-11-26T09:03:00
---
### Hypothesis
Calibrating each detector's scores per service makes one global threshold meaningful, so noisy services stop dominating the alerts.

### For / Against
For: small change and no extra compute.
Against: needs enough history per service, and new services start uncalibrated.

## Notes
