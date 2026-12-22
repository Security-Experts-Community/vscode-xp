const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { DiagnosticSeverity } = require('vscode-languageserver/node');
const { TextDocument } = require('vscode-languageserver-textdocument');
const { loadSource } = require('./load-source.cjs');

function loadValidator(name) {
  return loadSource(path.resolve(__dirname, '../src/validator', `${name}.ts`));
}

const classes = {
  correctnessAssignmentOnBlocks: 'CorrectnessAssignmentOnBlocks',
  filterEqualsValidator: 'FilterEqualsValidator',
  importanceAndSeverityValidator: 'ImportanceAndSeverityValidator',
  lowerFunctionResultValidator: 'LowerFunctionResultValidator',
  nestedLowerValidator: 'NestedLowerValidator',
  typeToStringConvertionValidator: 'TypeToStringConversionValidator',
  whitelistingAndAlertkeyValidator: 'WhitelistingAndAlertKeyValidator',
  whitelistingAndRuleNameValidator: 'WhitelistingAndRuleNameValidator'
};
async function diagnostics(name, source, language = 'co', locale) {
  const Validator = loadValidator(name)[classes[name]];
  return new Validator(locale).validate(
    TextDocument.create('file:///owned/rule.co', language, 1, source), 1000
  );
}
function markedText(source, diagnostic) {
  const document = TextDocument.create('file:///owned/rule.co', 'co', 1, source);
  return source.slice(
    document.offsetAt(diagnostic.range.start),
    document.offsetAt(diagnostic.range.end)
  );
}

test('all validators ignore inactive comment examples', async () => {
  const source = `# rule Wrong: Event
# filter::CheckWL_Test("Other", lower(src.host))
# $importance = "low"
# $incident.severity = "high"
# regex(lower(datafield1), "UPPER", 0)
# lower(src.host) == "UPPER"
# on Event {
#     status = "failure"
# }
# $x = dst.port + ":"
rule Right: Event
`;
  for (const name of Object.keys(classes)) {
    assert.deepEqual(await diagnostics(name, source), [], name);
  }
});

test('all validators ignore code-like content inside a quoted literal', async () => {
  const source = `$example = 'rule Wrong: Event\nfilter::CheckWL_Test("Other", lower(src.host))\n$importance = "low"\n$incident.severity = "high"\nregex(lower(datafield1), "UPPER", 0)\nlower(src.host) == "UPPER"\non Event {\n    status = "failure"\n}\n$x = dst.port + ":"'
rule Right: Event
`;
  for (const name of Object.keys(classes)) {
    assert.deepEqual(await diagnostics(name, source), [], name);
  }
});

test('filter assignment detects number/null/boolean/field values without requiring spaces', async () => {
  const source = `event E:
    filter {
        msgid=1
        and src.ip = null
        and status = true
        and src.port=dst.port
        and action == "start"
        and object != "file"
        and src.port >= 1
        and dst.port <= 2
    }
`;
  const found = await diagnostics('filterEqualsValidator', source);
  assert.equal(found.length, 4);
  assert.deepEqual(
    found.map((item) => markedText(source, item)),
    ['=', '=', '=', '=']
  );
});

test('filter blocks are not terminated by braces in string patterns or comments', async () => {
  const source = `event E:
    filter {
        regex(object.name, "a{1,3}", 0) != null # }
        and status = "failure"
    }
`;
  const found = await diagnostics('filterEqualsValidator', source);
  assert.equal(found.length, 1);
  assert.equal(markedText(source, found[0]), '=');
});

test('on/emit assignment reports its exact occurrence after code-like quoted content', async () => {
  const source = `rule R: E
    on E {
        $example = "status = failure }"
        status = "failure"
    }
emit {
    action = "start"
}
`;
  const found = await diagnostics('correctnessAssignmentOnBlocks', source);
  assert.equal(found.length, 2);
  assert.equal(found[0].range.start.line, 3);
  assert.equal(found[1].range.start.line, 6);
});

test('lower comparison handles single quotes and nested calls without reading strings as code', async () => {
  const source = `event E:
    filter {
        lower(coalesce(subject.account.name, object.account.name)) == 'Admin'
        and lower(src.host) != "SERVER"
        and lower(src.hostname) == "server"
    }
`;
  const found = await diagnostics('lowerFunctionResultValidator', source);
  assert.equal(found.length, 2);
});

test('nested lower permits case-insensitive regex and uppercase regex character classes', async () => {
  const source = `rule R: E
    on E {
        $a = regex(lower(subject.name), "(?i)UPN=(.*?)@", 1)
        $b = regex(lower(datafield1), "\\S{2,6}\\D+", 0)
        $c = regex(lower(datafield1), "UPN=(.*?)@", 1)
        $d = find_substr(lower(datafield1), "ADMIN")
    }
`;
  const found = await diagnostics('nestedLowerValidator', source);
  assert.equal(found.length, 2);
  assert.equal(found[0].range.start.line, 4);
  assert.equal(found[1].range.start.line, 5);
});

test('whitelisting key accepts equivalent multiline expressions and preserves literal dollar signs', async () => {
  const source = `event E:
    filter {
        filter::CheckWL_Test(
            "R",
            lower(join([src.host, subject.account.name], "|"))
        )
    }
rule R: E
    on E {
        copy_fields($src, src)
        copy_fields($subject, subject)
        $alert.key = lower(join([
            $src.host, $subject.account.name
        ], "|")) # cached expression
    }
`;
  assert.deepEqual(await diagnostics('whitelistingAndAlertkeyValidator', source), []);
  assert.deepEqual(await diagnostics('whitelistingAndRuleNameValidator', source), []);
  const different = `event E:
    filter { filter::CheckWL_Test("R", join([src.host], "$")) }
rule R: E
    on E { $alert.key = join([src.host], "") }
`;
  assert.equal((await diagnostics('whitelistingAndAlertkeyValidator', different)).length, 1);
});

test('whitelisting rule name accepts varied whitespace and warns about real mismatches', async () => {
  const source = `event E:
    filter { filter::CheckWL_Test('Right', src.host) }
rule\n    Right: E
`;
  assert.deepEqual(await diagnostics('whitelistingAndRuleNameValidator', source), []);
  const found = await diagnostics(
    'whitelistingAndRuleNameValidator',
    source.replace("'Right'", "'Wrong'")
  );
  assert.equal(found.length, 1);
  assert.equal(found[0].severity, DiagnosticSeverity.Warning);
  assert.equal(found[0].source, 'xp');
  assert.equal(markedText(source.replace("'Right'", "'Wrong'"), found[0]), 'Wrong');
});

test('numeric concatenation matches whole fields and not similar names or quoted examples', async () => {
  const source = `rule R: E
    on E {
        $a = custom_src.port + ":"
        $b = dstXport + ":"
        $c = src.port_name + ":"
        $d = dst.port + ":"
        $e = ":" + $src.port
        $f = ":" + string(dst.port)
    }
`;
  const found = await diagnostics('typeToStringConvertionValidator', source);
  assert.equal(found.length, 2);
  assert.equal(found[0].range.start.line, 5);
  assert.equal(found[1].range.start.line, 6);
});

test('numeric field offsets do not select the same text repeated inside a string', async () => {
  const source = `rule R: E
    on E {
        $a = count + "count"
        $b = $count + "$count"
        $c = "count" + count
        $d = "$count" + $count
    }
`;
  const found = await diagnostics('typeToStringConvertionValidator', source);
  assert.equal(found.length, 4);
  assert.deepEqual(
    found.map((item) => item.range.start.line),
    [2, 3, 4, 5]
  );
});

test('existing lower warnings and explicit importance/severity mismatches remain visible', async () => {
  const source = `rule R: E
    on E {
        $importance = "low"
        $x = match(lower(datafield1), "Admin*")
    }
emit {
    $incident.severity = "medium"
}
`;
  assert.equal((await diagnostics('nestedLowerValidator', source)).length, 1);
  assert.equal((await diagnostics('importanceAndSeverityValidator', source)).length, 1);
});

test('existing editor validation fixtures retain their diagnostic counts', async () => {
  const fixtures = [
    ['lowerFunctionResultValidator', 'lower_equals_error.co', 1],
    ['lowerFunctionResultValidator', 'lower_not_equals_error.co', 1],
    ['lowerFunctionResultValidator', 'lower_equals_noerror.co', 0],
    ['nestedLowerValidator', 'regex_lower_error.co', 2],
    ['nestedLowerValidator', 'regex_lower_noerror.co', 0],
    ['nestedLowerValidator', 'match_lower_error.co', 1],
    ['nestedLowerValidator', 'find_substr_lower_error.co', 1],
    ['filterEqualsValidator', 'multy_filter_equals_error.co', 2],
    ['correctnessAssignmentOnBlocks', 'on_incorrect_field_assignment.co', 1],
    ['correctnessAssignmentOnBlocks', 'on_second_incorrect_field_assignment.co', 1],
    ['correctnessAssignmentOnBlocks', 'emit_incorrect_field_assignment.co', 1],
    ['importanceAndSeverityValidator', 'importance_not_equals_severity.co', 1],
    ['importanceAndSeverityValidator', 'severity_equals_importance.co', 0],
    ['whitelistingAndAlertkeyValidator', 'alertkey_emit_definition_noerror.co', 0],
    ['whitelistingAndAlertkeyValidator', 'subrule_alertkey_redifinition.co', 0],
    ['whitelistingAndRuleNameValidator', 'whitelisting_and_corr_name_error.co', 1],
    ['typeToStringConvertionValidator', 'type_to_string/dst_port_concat.co', 2],
    ['typeToStringConvertionValidator', 'type_to_string/no_errors.co', 0]
  ];
  for (const [name, fixture, expected] of fixtures) {
    const source = fs.readFileSync(
      path.resolve(__dirname, '../../client/testFixture/validation', fixture),
      'utf8'
    );
    assert.equal((await diagnostics(name, source)).length, expected, `${name}: ${fixture}`);
  }
});

test('branch-dependent importance is not compared to the first literal as a constant', async () => {
  const source = `rule R: E
    on E {
        $importance = "low"
        if status == "failure" then
            $importance = "medium"
        endif
    }
emit {
    $incident.severity = "medium"
}
`;
  assert.deepEqual(await diagnostics('importanceAndSeverityValidator', source), []);
});

test('proven syntax diagnostics remain errors and use the initialized locale', async () => {
  for (const [name, source, english, russian] of [
    ['correctnessAssignmentOnBlocks', 'on A { status = "open" }', 'Use $status', 'Используйте $status'],
    ['filterEqualsValidator', 'filter { status = "open" }', 'Use ==', 'В filter используйте ==']
  ]) {
    const [en] = await diagnostics(name, source, 'co', 'en-US');
    const [ru] = await diagnostics(name, source, 'co', 'ru-RU');
    assert.equal(en.severity, DiagnosticSeverity.Error);
    assert.equal(ru.severity, DiagnosticSeverity.Error);
    assert.ok(en.message.startsWith(english));
    assert.ok(ru.message.startsWith(russian));
  }
  assert.equal((await diagnostics('lowerFunctionResultValidator', 'lower(src.host) == "HOST"'))[0].severity,
    DiagnosticSeverity.Warning);
});

test('literal content, nested wrappers and their positions are preserved', async () => {
  const lower = '"prefix" + lower(src.host) == "HOST"\nlower(src.host) == ("BAD")\nupper(lower(src.host)) == "OK"';
  const [comparison] = await diagnostics('lowerFunctionResultValidator', lower);
  assert.equal(markedText(lower, comparison), 'lower(src.host) == ("BAD")');
  const numeric = '\'"bad" + count\' + "x"\n"x" + ((count))\n"x" + string (count)';
  const [concat] = await diagnostics('typeToStringConvertionValidator', numeric);
  assert.equal(markedText(numeric, concat), '"x" + ((count))');
});

test('CheckWL excludes host and user arguments and accepts any optimized alternative', async () => {
  const key = 'whitelistingAndAlertkeyValidator';
  const body = (filter, assignment) =>
    'event E:\n filter { ' + filter + ' }\nrule R: E\n on E { ' + assignment + ' }';
  const base = 'filter::CheckWL_BlackListRegex("R", event_src.host, subject.account.name, src.host)';
  const optimized = 'filter::CheckWL_WhiteListValue_Opt_2("R", src.host, dst.host)';
  assert.deepEqual(await diagnostics(key, body(base, '$alert.key = src.host')), []);
  const [diagnostic] = await diagnostics(key, body(base, '$alert.key = event_src.host'));
  assert.equal(diagnostic.severity, DiagnosticSeverity.Warning);
  assert.deepEqual(await diagnostics(key, body(optimized, '$alert.key = dst.host')), []);
});

test('CheckWL follows aliases and copy_fields in execution order', async () => {
  const key = 'whitelistingAndAlertkeyValidator';
  const source = 'event E:\n filter { filter::CheckWL_Specific_Only("R", lower(src.host)) }\n' +
    'rule R: E\n on E {\n copy_fields($src, src)\n $alias = $src.host\n' +
    ' $src.host = dst.host\n $alert.key = lower($alias)\n }';
  assert.deepEqual(await diagnostics(key, source), []);
  const [mismatch] = await diagnostics(key, source.replace('lower($alias)', 'lower($src.host)'));
  assert.equal(mismatch.severity, DiagnosticSeverity.Warning);
  const [ambiguous] = await diagnostics(key, source.replace(' copy_fields($src, src)\n', ''));
  assert.equal(ambiguous.severity, DiagnosticSeverity.Information);
  assert.deepEqual(await diagnostics(key, source.replace('lower(src.host))', 'lower(alert.key))')
    .replace('lower($alias)', 'alert.key')), []);
});

test('CheckWL limits branch expansion and reports repeated keys once per event', async () => {
  const filter = 'filter::CheckWL_Specific_Only("R", src.host)';
  const statements = 'if msgid == "1" then $alert.key = dst.host else $alert.key = dst.host endif\n';
  const source = 'event E:\n filter { ' + filter + ' and ' + filter + ' }\nrule R: E\n on E {\n' +
    statements.repeat(30) + '\n }';
  const found = await diagnostics('whitelistingAndAlertkeyValidator', source);
  assert.equal(found.length, 1);
  assert.equal(found[0].severity, DiagnosticSeverity.Information);
  assert.equal(markedText(source, found[0]), 'src.host');
});
