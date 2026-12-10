# Qwen Code 0.29.8 and 0.28.3 dual-output receipt

Date: 2026-12-10. macOS arm64, Bun 1.4.4, Node 24.18.1. Refs #888, hub task 1516. This repeats the [0.28.3 dual-output procedure](2026-11-22-qwen-0283-dual-output.md) against source head `ad5a9040eb5a29fe20de4406ed61e1556a4a68b5`. The [ACP receipt](2026-12-10-qwen-0298-acp.md) records the two exact, integrity-checked package installs and the protected snapshot.

The Q2 controller used the repository's normal Bus and driver with a private HOME, hub state and native PTY. The required-suite controller bound the exact versions, Q2-qualified prefixes and settings modules in private copies of the existing controllers. The assertions, time bounds and protected fence logic stayed the same. Prompts went to the owned loopback fixture provider.

| Q2 check | 0.28.3 | 0.29.8 |
| --- | --- | --- |
| Submits while the first response was held / second queued | 1 / true | 1 / true |
| Second envelope delivered by Bus | yes | yes |
| Users / final Stops / message Stops / orphan Stops | 2 / 2 / 2 / 0 | 2 / 2 / 2 / 0 |
| First Stop < second user < second Stop | 9 < 10 < 17 | 9 < 10 < 17 |
| Provider requests / message counts / user counts | 2 / 2,4 / 1,2 | 2 / 2,4 / 1,2 |
| Final evidence closed, owned stop and unchanged fences | pass | pass |

Q2 result SHA-256 values are `6e7467066863a88a66ad05fb04d48aad097451030c6fa699fc54146e37d674d8` for the control and `d03029cf69ccfa64ae1d2df2140f15b0b7f91ab12e5ad70195ccd8db1ad3cabb` for the candidate.

Both versions passed all nine configuration checks in each case, Q7 exact version and positive network and kernel controls, Q3 allow/deny/TUI Enter/read-only/fixture MCP, Q5 unread FIFO and Q6 same-session resume without replay. Both runs confirmed owned stop and joined drains. Protected state, private prefix and producer fingerprints stayed unchanged.

Q3/Q5/Q6/Q7 result SHA-256 values are `f47b3cd91970cc688f7523bebcbe49e5108298fbc2b7799d3aca36c0b1750dbc` for the control and `4c2e0f4c072fbbc78c2c1227a85b216797155ed8b6324908523c7f8c638a242d` for the candidate.

Both versions repeated Q3/Q5/Q6/Q7 on the repository-pinned Bun 1.4.4 after the first run on Bun 1.4.2. Both repetitions passed with unchanged fences. Result SHA-256 values are `4fba22f62c12585ee8f02b7d489f5a235bbac60ebd43c5b67daafb26cf63dd4e` for the control and `f619afe0e5b2fad86c20a4d9e1802d468e08ea8958bc36dc7bf3b319c09a0c77` for the candidate.

Real accounts, production TUI use, Linux, lifetime containment beyond the observed groups and Q4 external stop remain unverified. The private install did not change machine trust or the global executable.
