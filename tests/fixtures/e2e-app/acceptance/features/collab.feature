Feature: Collaboration board

  # Scenario 1 is a MULTI-PERSONA gang: Casey acts, Drew verifies — two
  # sessions admitted all-or-nothing in one scenario instance (ADR-003).
  Scenario: Casey posts and Drew sees the welcome
    When Casey posts a greeting
    Then Drew should see a welcome note

  # Scenario 2 fails DETERMINISTICALLY: the broken-greeting assertion expects
  # the board to reject the post, but the fixture driver always accepts — so
  # the report must record a genuine business failure with no env seams.
  Scenario: Casey posts a broken greeting
    When Casey posts a broken greeting
