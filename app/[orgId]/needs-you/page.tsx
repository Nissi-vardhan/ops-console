import MainLayout from '@/components/layout/main-layout';
import { NeedsYouView } from '@/components/common/needs-you/needs-you-view';
import { TopHeader } from '@/components/layout/top-header';

// SC-847: one list of the questions waiting on Nissi, oldest first.
export default function NeedsYouPage() {
   return (
      <MainLayout header={<TopHeader title="Needs you" />} headersNumber={1}>
         <NeedsYouView />
      </MainLayout>
   );
}
