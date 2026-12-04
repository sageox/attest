Feature: CLI browser approval
  Scenario: Casey approves a running CLI
    Given Casey starts the approval CLI
    When Casey approves the CLI in the browser
    Then Casey sees the CLI finish

  @failure
  Scenario: Casey encounters a browser failure
    Given Casey starts the approval CLI
    When Casey encounters a browser failure
    Then Casey sees the CLI finish
