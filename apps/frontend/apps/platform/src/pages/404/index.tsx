import {
  buttonVariants,
  Page,
  PageActions,
  PageDescription,
  PageHeader,
  PageHeaderContent,
  PageTitle,
} from "@repo/design-system";
import { usePlatformStore } from "@repo/shared/platform";
import { Link } from "react-router-dom";

function NotFoundPage() {
  const user = usePlatformStore((state) => state.user);
  const target = user ? "/" : "/login";

  return (
    <Page className="items-center justify-center text-center">
      <PageHeader className="items-center justify-center">
        <PageHeaderContent className="items-center">
          <PageTitle>404</PageTitle>
          <PageDescription>页面不存在或已被移动</PageDescription>
        </PageHeaderContent>
      </PageHeader>
      <PageActions>
        <Link to={target} className={buttonVariants()}>
          {user ? "返回首页" : "返回登录"}
        </Link>
      </PageActions>
    </Page>
  );
}

export { NotFoundPage as Component };
