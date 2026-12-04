Feature: Checkout

  # EXIT CLASS: browser diagnostics — the web action FAILS, which is the one
  # cell that emits the full capture set (screenshot + DOM + console), so this
  # run's report is where every browser evidence panel must be non-empty.
  Scenario: The checkout button cannot be found
    When Tina opens the storefront
    Then Tina should reach the checkout page
