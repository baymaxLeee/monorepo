package sessionhost

import (
	"errors"
	"strings"
	"testing"
	"time"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/example/monorepo/inner-api-go/resourcegrant"
	innerruntime "github.com/example/monorepo/inner-api-go/runtime"
)

func TestAdminRPCErrorExposesDependencyFailuresWithoutLeakingGRPCDetails(t *testing.T) {
	tests := []struct {
		code       codes.Code
		wantStatus int
		wantCode   string
	}{
		{codes.PermissionDenied, 403, "capability_forbidden"},
		{codes.Unauthenticated, 401, "capability_unauthorized"},
		{codes.Aborted, 409, "capability_configuration_changed"},
		{codes.Unavailable, 503, "capability_service_unavailable"},
		{codes.DeadlineExceeded, 503, "capability_service_unavailable"},
	}
	for _, test := range tests {
		var applicationError *Error
		err := capabilityRPCError("resolve provider", status.Error(test.code, "sensitive upstream detail"))
		if !errors.As(err, &applicationError) {
			t.Fatalf("%s returned %T, want application error", test.code, err)
		}
		if applicationError.Status != test.wantStatus || applicationError.Code != test.wantCode {
			t.Fatalf("%s mapped to %#v", test.code, applicationError)
		}
		if strings.Contains(applicationError.Message, "sensitive") {
			t.Fatalf("%s leaked upstream detail: %q", test.code, applicationError.Message)
		}
	}
}

func TestAdminRPCErrorMapsOnlyWorkloadIdentityFailuresToBadGateway(t *testing.T) {
	for _, dependencyError := range []error{
		innerruntime.WorkloadAuthenticationError(),
		innerruntime.WorkloadAuthorizationError(),
	} {
		code := status.Code(dependencyError)
		if !innerruntime.IsWorkloadIdentityError(dependencyError) {
			t.Fatalf("test setup returned unmarked %v", code)
		}

		var applicationError *Error
		err := capabilityRPCError("resolve provider", dependencyError)
		if !errors.As(err, &applicationError) {
			t.Fatalf("%s returned %T, want application error", code, err)
		}
		if applicationError.Status != 502 || applicationError.Code != "internal_auth_failed" {
			t.Fatalf("%s mapped to %#v", code, applicationError)
		}
	}
}

func TestResourceGrantsAreScopedAndRefreshed(t *testing.T) {
	resolver := CapabilityResolver{resourceKeys: map[string]string{"knowledge": "knowledge-key", "canvas": "canvas-key"}}
	scope := AuthContext{UserID: "u", TenantID: "t", WorkspaceID: "w", WorkspaceRole: "member"}
	bindings := ResourceBindings{"canvas": {"project_id": "p", "canvas_id": "c"}}
	first, err := resolver.IssueResources(scope, bindings)
	if err != nil {
		t.Fatal(err)
	}
	second, err := resolver.IssueResources(scope, bindings)
	if err != nil {
		t.Fatal(err)
	}
	for audience, key := range resolver.resourceKeys {
		grant := first[audience]
		var claims map[string]string
		if grant.Token == second[audience].Token || time.Until(grant.ExpiresAt) <= 0 || resourcegrant.Open(audience, key, grant.Token, &claims) != nil || claims["workspace"] != "w" || claims["user"] != "u" || claims["tenant"] != "t" || claims["role"] != "member" || claims["canvas_id"] != bindings[audience]["canvas_id"] {
			t.Fatalf("invalid %s grant", audience)
		}
		if resourcegrant.Open("other", key, grant.Token, &claims) == nil {
			t.Fatal("grant crossed audience")
		}
	}
	if _, err := resolver.IssueResources(AuthContext{}, nil); err == nil {
		t.Fatal("accepted empty scope")
	}
	for _, bad := range []ResourceBindings{{"other": {}}, {"canvas": {"user": "other"}}, {"canvas": {"canvas_id": ""}}} {
		if _, err := resolver.IssueResources(scope, bad); err == nil {
			t.Fatal("accepted invalid resource binding")
		}
	}
}
