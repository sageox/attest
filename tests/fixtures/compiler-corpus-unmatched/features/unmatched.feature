Feature: Unmatched step corpus

  # The second step matches no live alias, so the whole scenario is soft-excluded
  # with reason "unmatched-step" (naming the offending step text).
  Scenario: A step nobody authored
    When Gabe registers for an account
    Then Gabe teleports to the moon
