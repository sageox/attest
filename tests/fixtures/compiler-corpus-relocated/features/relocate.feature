Feature: Relocated + nested L2 corpus

  # The business-action corpus lives under a RELOCATED dir (l2-actions/, set via
  # config.project.businessActions) AND in a NESTED subdirectory (nested/). Both
  # are advertised by the recursive config glob (`l2-actions/**/*.md`) and the
  # recursive corpus walk, so the compiler must honor them rather than crash
  # self-validation with a spurious "compiler bug".
  Scenario: relocated nested action compiles
    When Gabe greets the crowd
