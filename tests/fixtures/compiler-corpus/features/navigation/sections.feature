Feature: Section navigation

  Scenario Outline: Riley browses the workspace sections
    Given Riley registers for an account
    When Riley opens the <section> section
    Then Riley should be signed in

    Examples:
      | section  |
      | overview |
      | members  |
      | settings |
