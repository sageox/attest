Feature: Keeping score

  Scenario: A new game starts at zero
    Given Sam opens the scorekeeper
    Then Sam sees a score of 0

  Scenario: Add a point
    Given Sam opens the scorekeeper
    When Sam adds a point
    Then Sam sees a score of 1

  Scenario: Add two points in succession
    Given Sam opens the scorekeeper
    When Sam adds a point
    And Sam adds a point
    Then Sam sees a score of 2

  Scenario: Remove a point from the score
    Given Sam opens the scorekeeper
    When Sam adds a point
    And Sam adds a point
    And Sam removes a point
    Then Sam sees a score of 1

  Scenario: Reset a game after scoring
    Given Sam opens the scorekeeper
    When Sam adds a point
    And Sam resets the game
    Then Sam sees a score of 0
