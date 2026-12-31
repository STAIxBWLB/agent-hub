---------------------------- MODULE Cohort ----------------------------
EXTENDS Naturals
CONSTANTS Values, Cap, CheckTree
ASSUME Values = {0, 1} /\ Cap = 3 /\ CheckTree \in BOOLEAN

\* A predicate check over all input tuples, including unreachable ones.
\* Two distinct tasks. The other intent persists. Only the integrator
\* can change owner, so equality of generations implies equal revisions.
VARIABLES generation, targetGeneration, tree, targetTree, stopped, factsCurrent, requests
vars == <<generation, targetGeneration, tree, targetTree, stopped, factsCurrent, requests>>

Init == /\ generation \in Values
        /\ targetGeneration \in Values
        /\ targetTree \in Values
        /\ tree \in Values
        /\ stopped \in BOOLEAN
        /\ factsCurrent \in BOOLEAN
        /\ requests \in 1..Cap

Next == UNCHANGED vars
Spec == Init /\ [][Next]_vars

Accept == /\ generation = targetGeneration
          /\ stopped
          /\ factsCurrent
          /\ (~CheckTree \/ tree = targetTree)

\* At the cap a valid confirmation must still be possible. The conclusion
\* always requires the tree premise, even in the negative control.
SameTarget == <<generation, tree>> = <<targetGeneration, targetTree>>
AcceptsValid == (SameTarget /\ stopped /\ factsCurrent) => Accept
AcceptedTarget == Accept => (SameTarget /\ stopped /\ factsCurrent)
=======================================================================
