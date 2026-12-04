Feature: Ambiguity across files is broken by corpus-walk order, not specificity

  # Both action-alpha ("{persona} does {what}") and action-beta
  # ("{persona} does the ambiguous {thing} for {count} times") claim this step,
  # across two files, so the matcher returns AMBIGUOUS (it refuses to
  # disambiguate across files by ranking). Under ambiguity: warn the resolver
  # picks the FIRST claimant in corpus-walk order — action-alpha, which sorts
  # earlier — even though action-beta is more specific. This proves warn does NOT
  # re-introduce a cross-file specificity law: "records it and picks the first".
  Scenario: overlapping phrasings of differing specificity
    When Gabe does the ambiguous work for 5 times
