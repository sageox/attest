Feature: Account registration

  Scenario: A new user registers and is signed in
    When Gabe registers for an account
    Then Gabe should be signed in

  Scenario: A returning user creates a workspace
    Given Riley registers for an account
    When she creates a workspace called "Aurora"
    Then Riley should be signed in

  @wip
  Scenario: SSO onboarding is not built yet
    When Gabe registers for an account
    Then Gabe should be signed in
