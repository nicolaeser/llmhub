export async function insertDevelopmentFixtures(client) {
  await client.transaction(async (tx) => {
    const models = tx.orm.public;
    const company = await models.Organization.create({
      alias: "Example Company",
      maxBudget: "1000",
      budgetDuration: "1mo",
      labelKeys: ["environment", "workload"],
    });
    for (const alias of ["Engineering", "Operations"]) {
      const department = await models.Team.create({ alias, orgId: company.id, maxBudget: "400", budgetDuration: "1mo" });
      await models.Project.create({
        alias: `${alias} Sandbox`,
        orgId: company.id,
        teamId: department.id,
        maxBudget: "200",
        budgetDuration: "1mo",
      });
      await models.Member.create({
        name: `${alias} Example Person`,
        email: `${alias.toLowerCase()}@example.test`,
        orgId: company.id,
        teamId: department.id,
        maxBudget: "100",
        budgetDuration: "1mo",
      });
    }
  });
}
