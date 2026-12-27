## Review with arev

- For a hub task, file with `hub_task_done` to start review once.
- For a PR without a hub task, use the CLI. Run `arev run --pr N --implementer ID --expect-head SHA`, settle findings and check `arev gate --pr N --head SHA`. Review each new head again.
