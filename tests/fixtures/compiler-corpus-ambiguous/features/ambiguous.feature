Feature: Ambiguous step corpus

  # Two business-action files claim the same primary phrasing, so the matcher
  # returns AMBIGUOUS and the compiler hard-errors under ambiguity: fail.
  Scenario: One phrasing, two behaviors
    When Gabe does the ambiguous thing
