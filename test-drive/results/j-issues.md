# Section J issues (tester T4)

No issues found.

What was run (scripts: `test-drive/j.mjs`, helper `test-drive/j-domain.mjs`):

- J1 (aggregate): orders, lines, tags, customers as references, products, a category tree (re-parented, new category). Edits: 5 inserts, 4 updates, 2 deletes. The change set counts equal the counts of a row-by-row comparison and the literal expectation. After save and merge, a fresh load equals the edited graph row by row. Control: a wrong update count fails.
- J2 (random graphs): 1,000 seeds (1 to 1000). Each seed: a random starting graph (categories, products, customers, orders with 0 to 3 lines and 0 to 3 tags), 1 to 8 random edits (status, add/change/remove line, add/remove tag, product price, new category, new order, removal of an order with its children). Change set counts equal the row-by-row counts for every seed (no needless updates); the reloaded graph equals the edited graph; checkFile clean. Totals: 4,499 edits, 1,761 inserts, 1,042 updates, 1,384 deletes. Control: one extra row on seed 1 fails. Run time 858 s.
- J3 (two people): (a) mapper `merge` of two change sets: identical edits coalesce, different tags merge, the result on main equals the graph with both edits; (b) the same cell changed differently, and mergeBack of the same pair through two workspaces: both report a conflict (`ChangeSetConflictError`, `refusalOf` = "conflicts"); (c) a non-conflicting pair through mergeBack: both merge, both edits on main. Controls: two wrong expectations fail.
- J4 (partial loads): open orders loaded, four closed orders hidden (with `known`). Hidden orders and their lines unchanged on main byte for byte; visible edits, a deletion and a new order landed; the new id is 6 with `known` (4 without, which would collide with a hidden row, as the guide says). Controls: a wrong id fails.

Not run in J: a collision of a new id with a hidden row that is saved anyway (the guide says `known` prevents it; the behaviour without `known` was only measured in the diff, not saved).
