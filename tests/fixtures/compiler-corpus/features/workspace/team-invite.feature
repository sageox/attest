Feature: Workspace invitations

  # A Rule-scoped scenario: the enclosing Rule name rides every expanded plan
  # (ExpandedRunPlan.rule) into the scenario-started event and the report, so
  # the dashboard can group by Rule without re-reading the feature file.
  Rule: Only invited people join a workspace

    Scenario: Gabe invites Riley, who joins
      Given Gabe registers for an account
      And Gabe creates a workspace called "Helix"
      When Gabe invites Riley to the workspace
      And Riley opens the invite link
      Then Riley should be signed in
