## Design specs

- Markdown id/type/paths define coverage. Check propose/accept notices or hub_specs. Read affected specs. Follow or reconcile boundaries, contracts, invariants and decisions. If rules change, update the spec in that change. Only people edit verified-against.
- Preserve unchanged specs. For public specs review, ack each unchanged covering spec at submitted head via hub_task_done spec_ack [{id,reason}] with public reasons. Add missed acks via hub_spec_ack {id,head,spec_ack}.
