Feature: Root level registration

  Scenario: Gabe registers at the root
    When Gabe registers for an account
    Then Gabe should be signed in
