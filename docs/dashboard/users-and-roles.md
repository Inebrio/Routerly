---
title: Users & Roles
sidebar_position: 7
---

# Dashboard: Users & roles

Routerly has a role-based access control (RBAC) system for the dashboard. Users are granted permissions via roles. Three built-in roles are provided; you can create additional custom roles with any combination of permissions.

---

## Permissions

| Permission | Description |
|-----------|-------------|
| `router:read` | View all routers and their configuration (global: not limited by router membership) |
| `router:write` | Create, edit, and delete routers |
| `model:read` | View registered models |
| `model:write` | Create, edit, and delete models |
| `user:read` | View dashboard users |
| `user:write` | Create, edit, and delete users, assign roles. You can only grant, edit or remove users and roles whose permissions you hold yourself; otherwise the action is refused with 403 |
| `report:read` | View usage analytics and request logs |
| `settings:read` | View global settings |
| `settings:write` | Change global settings |
| `notification:write` | Manage notification channels and rules |
| `token:read` | View router tokens (the token list in router responses is hidden without `token:read`, `token:write` or `router:write`) |
| `token:write` | Create, edit and revoke router tokens (also granted by `router:write`) |
| `role:write` | Create, edit, and delete custom roles (also granted by `user:write`) |
| `audit:read` | Read the audit log |
| `modules:read` | View which modules are installed and enabled |
| `connections:read` | View provider connections |
| `connections:manage` | Create, edit, and delete provider connections |
| `resilience:read` | View retry, timeout, and fallback settings |
| `resilience:manage` | Change retry, timeout, and fallback settings |
| `profiles:read` | View [routing profiles](./profiles.md) |
| `profiles:manage` | Create, edit, and delete routing profiles |
| `optimizers:read` | View the [optimizer](../concepts/optimizers.md) catalog, samples, and previews |
| `optimizers:manage` | Change a router's optimizer pipeline |
| `experiments:read` | View [experiments](./experiments.md) and their metrics |
| `experiments:manage` | Create, edit, and delete experiments, manage their tokens |
| `spend-groups:read` | View [spend groups](./spend-groups.md) and their usage; read spend limits (API) |
| `spend-groups:manage` | Create, edit, and delete spend groups and spend limits |
| `config:export` | [Export the configuration](../concepts/config-transfer.md) of the sections you can read, without secrets |
| `config:secrets` | Add router and experiment tokens and connection credentials to an export, encrypted with a passphrase |
| `config:import` | Import a configuration file |

---

## Built-in roles

| Role | Permissions |
|------|-------------|
| `admin` | All permissions |
| `operator` | Everything except `user:write`, `role:write`, `settings:write`, `audit:read`, `resilience:*`, `trace:*`, `config:secrets` |
| `viewer` | `router:read`, `model:read`, `report:read`, `settings:read`, `token:read`, `audit:read`, `modules:read`, `connections:read`, `profiles:read`, `optimizers:read`, `experiments:read` |

---

## Managing users

![Users list showing email, role badge, and action buttons](../assets/screenshot-settings-users.png)

### Adding a user

1. Open **Users** in the sidebar
2. Click **+ New user**
3. Enter the email address, password, and assign a role
4. Click **Create**

The new user can log in immediately.

### Editing a user

Click a row, or its **Edit** icon, to change the user's email, password, or
role. With `user:write` missing the row is inert and the icon is hidden.

The page also shows the **Spend limits** that name the user (read only, with `spend-groups:read`): one row per limit with the model it is restricted to (or *All models*), what is used so far and when it resets. With `spend-groups:manage` each row has **Edit limits**, which opens the [spend limit](spend-groups.md) page; the limit itself is never edited here. Without `spend-groups:read` the section is not shown and nothing is requested. Tokens are assigned to a user from the [token form](routers.md#user-of-a-token).

### Removing a user

Click the **Delete** icon and confirm. The user's session is invalidated immediately. If spend limits name the user, the confirmation says how many are left without effect (they are not deleted: remove them from the Limits tab).

---

## Custom roles

![Roles page showing built-in roles and their permission badges](../assets/screenshot-settings-roles.png)

Custom roles let you define granular permission sets for specific team members.

### Creating a custom role

1. Open **Roles** in the sidebar
2. Click **+ New role**
3. Give the role a name (e.g. `billing_reviewer`)
4. Check the permissions this role should have
5. Click **Save**

Custom roles can be assigned to users the same way as built-in roles.

### Editing / Deleting a custom role

Click **Edit** to change the role's permissions. Users with this role are affected immediately.

Click **Delete** to remove the role. Users who had this role will lose their dashboard access. Reassign them first.

---

## Router-level user assignment

Users can also be assigned to specific routers (from the router's **Users** tab). This limits their access to that router without changing their global role.

---

## CLI management

```bash
# List all users
routerly user list

# Add a user
routerly user add --email ops@example.com --role operator

# Remove a user
routerly user remove --email ops@example.com

# List roles
routerly role list

# Add a custom role
routerly role add --id billing_reviewer --name "Billing Reviewer" --permissions report:read

# Remove a custom role
routerly role remove billing_reviewer
```
