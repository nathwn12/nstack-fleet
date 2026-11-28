@{
    # Correctness and credential-safety rules only; no style or naming rules,
    # so a repository can keep its own conventions without fighting the gate.
    IncludeRules = @(
        'PSAvoidUsingComputerNameHardcoded',
        'PSAvoidUsingConvertToSecureStringWithPlainText',
        'PSAvoidUsingUsernameAndPasswordParams',
        'PSReservedParams'
    )
    ExcludeRules = @()
}
