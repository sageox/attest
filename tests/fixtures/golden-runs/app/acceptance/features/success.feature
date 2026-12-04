Feature: Storefront browsing

  # The one fixture carrying a Gherkin RULE: the report groups
  # Feature → Rule → Scenario, and a corpus with no rule anywhere would leave
  # that heading unrendered in every golden fixture.
  Rule: A shopper can always see what is for sale

    # EXIT CLASS: success — every step passes, the run headline is PASSED, and
    # the report carries no failure callout anywhere.
    Scenario: Tina opens the storefront and reads the catalogue
      When Tina opens the storefront
      Then Tina should see the catalogue
