---
type: project
status: active
summary: A small forecast web app: Flask backend, a cached weather API client and a static frontend.
aliases: [forecast app]
tags: [project]
created: 2026-10-01
updated: 2026-11-23
---
# weather-app

## Summary
- 2026-10-01: A small web app that shows a seven-day forecast for a saved list of cities.

## Stack
- 2026-10-01: Flask, the requests library, SQLite for the cache, plain HTML and CSS.

## Decisions
- 2026-10-12: cache forecast responses for 30 minutes in SQLite, because the weather API allows 1,000 calls a day on the free plan. **Superseded 2026-11-23:** the cache lasts 10 minutes since the paid plan.
- 2026-10-20: store temperatures in Celsius and convert in the browser, so one cached response serves every unit setting.

## Gotchas
- 2026-10-15: the weather API returns HTTP 429 (rate limited) when the cache is cold after a deploy and every city refreshes at once. Stagger the refresh with a random delay.
- 2026-11-05: forecast times shown an hour off after the clocks change: the API sends UTC and the page used the server's offset. Convert with the city's time zone name.
