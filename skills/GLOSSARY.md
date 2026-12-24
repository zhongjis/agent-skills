# Skills

The skill catalog supplies reusable instructions to agents across harnesses.

## Language

### Instructions

**Harness**:
The environment that hosts an agent and its conversations.
_Avoid_: Model family when referring to the host.

**Skill**:
A reusable set of instructions for a capability or workflow.

**Mode**:
A set of instructions that a user activates across requests in a conversation.
_Avoid_: Task mode when referring to persistent instructions.

**Reference**:
Supporting instructions that a **Skill** draws on when a particular operation or decision arises.
_Avoid_: Scenario for a single operation.

### Catalog and distribution

**Authored skill**:
A **Skill** created and maintained in this project.

**Adapted skill**:
A **Skill** based on another source whose instructions this project maintains and can change.

**Vendored skill**:
A **Skill** imported as a complete unit with its upstream instructions intact.
_Avoid_: Adapted skill when the project preserves the source unchanged.

**Profile**:
A selection of **Skills** for personal or work use. Both profiles include general skills.

**Skill projection**:
A copy or link that makes a **Skill** available to a particular **Harness** or project.
_Avoid_: Fork when the original remains the source of truth.
