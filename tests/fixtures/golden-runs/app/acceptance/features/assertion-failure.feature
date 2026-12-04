Feature: Cart badge

  # EXIT CLASS: assertion failure — the verb COMPLETES cleanly and the authored
  # assertion is what fails, so the report must show a ✗ check carrying the
  # actual value beside a completed envelope (the completed-vs-passed boundary).
  Scenario: Tina expects two items in the cart
    When Tina opens the storefront
    Then Tina should see two items in the cart
