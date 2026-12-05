## Design specs

- Design specs are Markdown files with `id` and `type` frontmatter whose `paths` name the files they govern. The hub names the specs covering a task when you propose or accept it, and `hub_specs` answers on request.
- Read a covering spec when your change touches a boundary, contract, invariant or decision it states. Follow it, or reconcile the contradiction; never silently diverge.
- When your change alters one of those, update the owning spec in the same change. Never edit `verified-against`; a person stamps it.
- For a move, rename or refactor that preserves those rules, leave the spec as written. For public work with specs review enabled, pass `spec_ack: [{id, reason}]` to `hub_task_done` for each unchanged covering spec at the submitted head, with its id and a public reason such as "moves only, with the same boundaries and contracts", to avoid a roadmap drift report. After filing, add a missed acknowledgement with `hub_spec_ack {id, head, spec_ack}` at the filed head.
