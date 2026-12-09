// Instrumented-test dependencies added for a capture run when a prototype's
// app module doesn't declare them.
const test = require("node:test");
const assert = require("node:assert/strict");
const { addTestDependencies } = require("../src/kotlin-crawler");

const KTS_NONE = `plugins { id("com.android.application") }

android { defaultConfig { testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner" } }

dependencies {
    val composeBom = platform(libs.androidx.compose.bom)
    implementation(composeBom)
    implementation(libs.androidx.activity.compose)
    // a } in a comment, and "}" in a string, don't end the block
    implementation("com.example:thing:1.0") { because("}") }
    testImplementation(libs.junit)
}
`;

const KTS_TEMPLATE = `dependencies {
    implementation(platform(libs.androidx.compose.bom))
    testImplementation(libs.junit)
    androidTestImplementation(libs.androidx.junit)
    androidTestImplementation(libs.androidx.espresso.core)
    androidTestImplementation(platform(libs.androidx.compose.bom))
    androidTestImplementation(libs.androidx.ui.test.junit4)
}
`;

test("nothing is added when the template's test dependencies are there", () => {
  assert.equal(addTestDependencies(KTS_TEMPLATE), null);
});

test("all four are added at the end of dependencies, with the module's Compose BOM", () => {
  const r = addTestDependencies(KTS_NONE);
  assert.deepEqual(r.names, ["Compose ui-test-junit4", "androidx.test.ext:junit", "androidx.test:runner", "Espresso 3.7", "junit"]);
  const block = r.content.slice(r.content.indexOf("dependencies {"));
  assert.match(block, /testImplementation\(libs\.junit\)\n\n    \/\/ \[quiver-injected\][^\n]*\n    androidTestImplementation\(platform\(libs\.androidx\.compose\.bom\)\)\n    androidTestImplementation\("androidx\.compose\.ui:ui-test-junit4"\)/);
  assert.ok(r.content.trimEnd().endsWith('androidTestImplementation("junit:junit:4.13.2")\n}'));
  assert.equal(addTestDependencies(r.content), null, "running it twice adds nothing more");
});

test("only the missing ones are added", () => {
  const partial = KTS_TEMPLATE.replace("    androidTestImplementation(libs.androidx.ui.test.junit4)\n", "");
  const r = addTestDependencies(partial);
  assert.deepEqual(r.names, ["Compose ui-test-junit4"]);
  assert.ok(!/\[quiver-injected\][\s\S]*platform\(/.test(r.content), "the BOM is already on androidTest");
});

test("Groovy build files, and no BOM: ui-test-junit4 is left out", () => {
  const groovy = `dependencies {
    implementation 'androidx.activity:activity-compose:1.9.0'
    testImplementation 'junit:junit:4.13.2'
}
`;
  const r = addTestDependencies(groovy);
  assert.deepEqual(r.names, ["androidx.test.ext:junit", "androidx.test:runner", "Espresso 3.7", "junit"]);
  assert.ok(!r.content.includes("ui-test-junit4"));
});
