Feature: Deploying from the terminal

  Scenario: Riley approves a deploy at the prompt
    Given Riley starts a deploy to production
    When Riley approves the deploy
    Then Riley sees the deploy finish
