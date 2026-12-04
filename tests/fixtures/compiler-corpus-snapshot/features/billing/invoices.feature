@billing
Feature: Invoices

  @pending
  Scenario: Quinn views a parked invoice
    When Quinn registers for an account
    Then Quinn should be signed in

  @wip @pending
  Scenario: Nova sees a draft invoice parked twice
    When Nova registers for an account
    Then Nova should be signed in

  Scenario: Riley exports an invoice nobody wired up
    Given Riley registers for an account
    When Riley exports the invoice as a spreadsheet
    Then Riley should be signed in

  @audit
  Rule: Invoice sections are auditable

    Scenario Outline: Riley audits the <section> section
      Given Riley registers for an account
      When Riley opens the <section> section
      Then Riley should be signed in

      Examples: Core sections
        | section  |
        | overview |
        | members  |

      @pending
      Examples: Parked sections
        | section  |
        | settings |

    Scenario: Gabe creates a ledger workspace
      When Gabe registers for an account
      And Gabe creates a workspace called "Ledger"
      Then Gabe should be signed in

    Scenario: Gabe creates a ledger workspace
      When Gabe registers for an account
      And he creates a workspace called "Ledger Two"
      Then Gabe should be signed in

    @pending
    Scenario Outline: Nova reviews the <section> ledger
      Given Nova registers for an account
      When Nova opens the <section> section
      Then Nova should be signed in

      Examples:
        | section |
        | history |
