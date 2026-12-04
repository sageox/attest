Feature: Capture-vs-Examples-column collision corpus

  # The step captures a literal into NAME while the Examples block also declares
  # a `name` column. A real capture and an outline column sharing one name is a
  # silent semantics fork, so the compiler hard-errors (§3.3) rather than pick.
  Scenario Outline: a capture collides with an Examples column
    When Gabe registers as Aurora

    Examples:
      | name |
      | home |
