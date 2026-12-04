Feature: Nightly report

  # EXIT CLASS: timeout — the verb outlives its per-invocation budget, so the
  # envelope is `timeout` with null data and the implicit completion gate is
  # what fails (no authored assertion is involved).
  Scenario: The nightly report never answers
    When Tina requests the nightly report
