package application

import "github.com/example/monorepo/inner-api-go/sessionhost"

func (p Conversation) binding() sessionhost.Binding {
	return sessionhost.Binding{Product: "chat", ID: p.ID, RuntimeSessionID: p.RuntimeSessionID}
}

func ProjectConversation(product Conversation, runtimeValue any) map[string]any {
	projected, _ := sessionhost.ProjectRuntimeValue(product.binding(), runtimeValue).(map[string]any)
	if projected == nil {
		projected = map[string]any{}
	}
	projected["id"] = product.ID
	projected["user_id"] = product.UserID
	projected["tenant_id"] = product.TenantID
	projected["workspace_id"] = product.WorkspaceID
	runtimeTitle, _ := projected["title"].(string)
	projected["title"] = displayTitle(product.Title, runtimeTitle)
	projected["has_custom_title"] = product.Title != ""
	projected["created_at"] = isoMilliseconds(product.CreatedAt)
	projected["updated_at"] = isoMilliseconds(product.UpdatedAt)
	return projected
}

func displayTitle(explicit, automatic string) string {
	if explicit != "" {
		return explicit
	}
	if automatic != "" {
		return automatic
	}
	return "新对话"
}
