Feature: Native URL observations through a transported driver

  @url-positive
  Scenario: Casey observes the fixture destination
    When Casey opens the navigation fixture
    And Casey waits for the exact destination
    Then Casey observes the destination pattern again

  @url-negative
  Scenario: Casey never reaches an absent destination
    When Casey opens the stationary fixture
    Then Casey waits for an absent destination
