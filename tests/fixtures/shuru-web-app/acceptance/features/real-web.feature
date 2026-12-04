Feature: Real web smoke

  Scenario: Casey reads the example page
    When Casey opens the example page
    Then Casey extracts the main heading
    And Casey follows the more information link
