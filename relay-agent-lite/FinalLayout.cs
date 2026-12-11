using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace SupraAgentLite {
    internal sealed partial class MainForm {
        private static readonly Color Navy=Color.FromArgb(13,38,80),Blue=Color.FromArgb(37,99,235),
            Green=Color.FromArgb(5,150,105),Amber=Color.FromArgb(217,119,6),Red=Color.FromArgb(220,38,38),
            Surface=Color.FromArgb(241,245,251),Border=Color.FromArgb(202,214,230),Ink=Color.FromArgb(15,29,51);
        private static Label Heading(string text,int size=12) => new Label{Text=text,AutoSize=true,Font=new Font("Segoe UI",size,FontStyle.Bold),ForeColor=Ink,Margin=new Padding(0,3,8,5)};
        private static FlowLayoutPanel Strip() => new FlowLayoutPanel{Dock=DockStyle.Fill,AutoSize=true,WrapContents=true,Padding=new Padding(6),Margin=Padding.Empty,BackColor=Color.Transparent};
        private static void Style(Button b,Color color,bool outline=false){
            b.AutoSize=true;b.Height=34;b.MinimumSize=new Size(82,34);b.Padding=new Padding(7,0,7,0);
            b.Margin=new Padding(3);b.FlatStyle=FlatStyle.Flat;b.FlatAppearance.BorderSize=outline?1:0;
            b.FlatAppearance.BorderColor=color;b.BackColor=outline?Color.White:color;b.ForeColor=outline?color:Color.White;
            b.Font=new Font("Segoe UI",9.5f,FontStyle.Bold);b.UseVisualStyleBackColor=false;
        }
        private static TableLayoutPanel Card(int rows=2){
            var t=new TableLayoutPanel{ColumnCount=1,RowCount=rows,Dock=DockStyle.Fill,BackColor=Color.White,Padding=new Padding(10),Margin=new Padding(5),AutoSize=false,CellBorderStyle=TableLayoutPanelCellBorderStyle.None};
            t.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,100));return t;
        }
        private void BuildFinalLayout(){
            BackColor=Surface;ForeColor=Ink;
            var root=new TableLayoutPanel{Dock=DockStyle.Fill,ColumnCount=1,RowCount=5,BackColor=Surface,Padding=Padding.Empty};
            root.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,100));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.Absolute,128));root.RowStyles.Add(new RowStyle(SizeType.Percent,100));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));Controls.Add(root);
            var header=new TableLayoutPanel{ColumnCount=2,RowCount=1,Dock=DockStyle.Fill,AutoSize=true,BackColor=Navy,Padding=new Padding(12,8,12,8),Margin=Padding.Empty};
            header.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,100));header.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            var brand=Strip();brand.WrapContents=false;brand.Padding=Padding.Empty;
            if(appIcon!=null)brand.Controls.Add(new PictureBox{Image=appIcon.ToBitmap(),SizeMode=PictureBoxSizeMode.Zoom,Size=new Size(48,48),Margin=new Padding(0,0,10,0)});
            var title=Heading("SUPRA Agent",20);title.ForeColor=Color.White;title.Margin=new Padding(0,8,0,0);brand.Controls.Add(title);var liteTitle=Heading("Lite",20);liteTitle.ForeColor=Color.FromArgb(34,211,238);liteTitle.Margin=new Padding(0,8,0,0);brand.Controls.Add(liteTitle);header.Controls.Add(brand,0,0);
            var headActions=Strip();headActions.FlowDirection=FlowDirection.RightToLeft;headActions.WrapContents=false;headActions.Padding=Padding.Empty;Style(exit,Red);Style(logout,Blue);
            headActions.Controls.Add(exit);headActions.Controls.Add(logout);var account=Strip();account.Padding=Padding.Empty;identity.ForeColor=Color.White;identity.Font=new Font("Segoe UI",9,FontStyle.Bold);identity.MaximumSize=new Size(200,0);identity.Margin=new Padding(4,10,6,0);account.Controls.Add(identity);accountPanel=account;headActions.Controls.Add(accountPanel);header.Controls.Add(headActions,1,0);root.Controls.Add(header,0,0);
            username.Width=140;password.Width=140;input.Width=190;search.Width=200;rosterFilter.Width=120;
            var auth=Strip();auth.BackColor=Color.White;auth.Padding=new Padding(12,3,12,3);
            var loginBar=Strip();loginBar.Padding=Padding.Empty;Add(loginBar,new Label{Text="Tài khoản",AutoSize=true,Margin=new Padding(0,8,4,0)},username,new Label{Text="Mật khẩu / OTP",AutoSize=true,Margin=new Padding(6,8,4,0)},password,login,otp);
            Style(login,Blue);Style(otp,Blue,true);loginPanel=loginBar;auth.Controls.Add(loginPanel);
            root.Controls.Add(auth,0,1);
            var top=new TableLayoutPanel{Dock=DockStyle.Fill,ColumnCount=2,RowCount=1,Padding=new Padding(7,4,7,0),Margin=Padding.Empty};
            top.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,55));top.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,45));
            var pick=Card();pick.RowStyles.Add(new RowStyle(SizeType.AutoSize));pick.RowStyles.Add(new RowStyle(SizeType.Percent,100));
            pick.Controls.Add(Heading("Xử lý Picklist",13),0,0);var entry=new TableLayoutPanel{Dock=DockStyle.Fill,ColumnCount=3,RowCount=1,Margin=Padding.Empty};
            entry.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));entry.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,100));entry.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            entry.Controls.Add(new Label{Text="Picklist:",AutoSize=true,Anchor=AnchorStyles.Left},0,0);input.Dock=DockStyle.Fill;input.Margin=new Padding(5,8,5,0);entry.Controls.Add(input,1,0);Style(submit,Green);entry.Controls.Add(submit,2,0);pick.Controls.Add(entry,0,1);top.Controls.Add(pick,0,0);
            var state=Card();state.BackColor=Color.FromArgb(234,246,240);state.RowStyles.Add(new RowStyle(SizeType.AutoSize));state.RowStyles.Add(new RowStyle(SizeType.Percent,100));
            primaryStatus.Font=new Font("Segoe UI",14,FontStyle.Bold);state.Controls.Add(primaryStatus,0,0);
            var stateLine=new TableLayoutPanel{Dock=DockStyle.Fill,ColumnCount=2,RowCount=2,Margin=Padding.Empty};
            stateLine.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,100));stateLine.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            stateLine.RowStyles.Add(new RowStyle(SizeType.AutoSize));stateLine.RowStyles.Add(new RowStyle(SizeType.Percent,100));
            status.AutoSize=false;status.Dock=DockStyle.Fill;status.AutoEllipsis=true;status.TextAlign=ContentAlignment.MiddleLeft;status.ForeColor=Ink;status.Font=new Font("Segoe UI",9);
            Style(recover,Amber,true);recover.Anchor=AnchorStyles.Right;syncStatus.AutoSize=false;syncStatus.Height=22;syncStatus.Dock=DockStyle.Fill;syncStatus.AutoEllipsis=true;syncStatus.ForeColor=Green;syncStatus.Font=new Font("Segoe UI",9,FontStyle.Bold);
            stateLine.Controls.Add(syncStatus,0,0);stateLine.SetColumnSpan(syncStatus,2);stateLine.Controls.Add(status,0,1);stateLine.Controls.Add(recover,1,1);state.Controls.Add(stateLine,0,1);top.Controls.Add(state,1,0);root.Controls.Add(top,0,2);
            var devices=Card(3);devices.Margin=new Padding(12,5,12,7);devices.Padding=new Padding(10,7,10,10);
            devices.RowStyles.Add(new RowStyle(SizeType.AutoSize));devices.RowStyles.Add(new RowStyle(SizeType.AutoSize));devices.RowStyles.Add(new RowStyle(SizeType.Percent,100));
            devices.Controls.Add(Heading("Danh sách thiết bị",14),0,0);
            var filter=Strip();filter.Padding=Padding.Empty;rosterFilter.Items.AddRange(new object[]{"Tất cả","PDA Picker","Agent Stable","Agent Lite","Web","PDA khác"});rosterFilter.SelectedIndex=0;
            Style(refresh,Blue,true);Style(call,Blue);Style(chat,Blue);Style(end,Amber);Style(kick,Green);Style(unlock,Amber,true);
            Add(filter,search,rosterFilter,refresh,call,chat,end,kick,unlock);devices.Controls.Add(filter,0,1);
            roster.EnableHeadersVisualStyles=false;roster.BorderStyle=BorderStyle.FixedSingle;roster.GridColor=Border;roster.BackgroundColor=Color.White;
            roster.ColumnHeadersHeight=36;roster.ColumnHeadersHeightSizeMode=DataGridViewColumnHeadersHeightSizeMode.DisableResizing;
            roster.ColumnHeadersDefaultCellStyle.BackColor=Color.FromArgb(226,232,241);roster.ColumnHeadersDefaultCellStyle.ForeColor=Ink;
            roster.ColumnHeadersDefaultCellStyle.Font=new Font("Segoe UI",9,FontStyle.Bold);
            roster.DefaultCellStyle.ForeColor=Ink;roster.DefaultCellStyle.BackColor=Color.White;roster.DefaultCellStyle.SelectionBackColor=Color.FromArgb(204,225,250);roster.DefaultCellStyle.SelectionForeColor=Ink;
            roster.AlternatingRowsDefaultCellStyle.BackColor=Color.FromArgb(247,249,253);roster.RowTemplate.Height=34;roster.AllowUserToResizeRows=false;
            roster.CellFormatting+=(s,e)=>{if(e.RowIndex<0||e.ColumnIndex!=7)return;var row=roster.Rows[e.RowIndex].Tag as Dictionary<string,object>;if(row==null)return;e.CellStyle.ForeColor=LocalState.Get(row,"row_kind")=="PICKER"?Green:Blue;};
            devices.Controls.Add(roster,0,2);root.Controls.Add(devices,0,3);
            var footer=Strip();footer.BackColor=Color.FromArgb(231,238,248);footer.Padding=new Padding(12,4,12,4);
            startup.Margin=new Padding(0,9,18,0);Style(update,Blue,true);Style(logs,Blue,true);Add(footer,startup,update,logs,new Label{Text="Phiên bản: "+LiteApi.ClientVersion,AutoSize=true,Margin=new Padding(12,9,0,0)});root.Controls.Add(footer,0,4);
        }
        private async Task UnlockPicker(){
            if(api.Session==null||busyAuth||busyRoster||busyUpdate)return;
            var instance=api.Session.Instance;busyRoster=true;Buttons();
            try{
                var result=await api.Relay("locks");if(LocalState.Get(result,"status")!="OK")throw new ApiException(0,"LOCK_LIST_UNAVAILABLE");
                var rows=((System.Collections.IEnumerable)result["rows"]).Cast<object>().Select(LocalState.Map).Where(r=>r!=null).ToList();
                if(rows.Count==0){status.Text="Không có Picker đang bị khóa";return;}
                using(var dialog=new Form{Text="Mở khóa Picker",Size=new Size(660,380),MinimumSize=new Size(520,300),StartPosition=FormStartPosition.CenterParent,Font=Font,BackColor=Surface}){
                    var grid=Grid();grid.Columns.Add("User","Tài khoản Picker");grid.Columns.Add("Level","Mức khóa");grid.Columns.Add("Until","Tự mở khóa lúc");grid.RowTemplate.Height=32;
                    foreach(var r in rows){if(!long.TryParse(LocalState.Get(r,"locked_until_ms"),out var until)||until<=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())continue;
                        var i=grid.Rows.Add(LocalState.Get(r,"user_id"),LocalState.Get(r,"lock_level"),DateTimeOffset.FromUnixTimeMilliseconds(until).ToLocalTime().ToString("dd/MM/yyyy HH:mm"));grid.Rows[i].Tag=r;}
                    var bar=Strip();bar.Dock=DockStyle.Bottom;var ok=new Button{Text="Mở khóa đã chọn",DialogResult=DialogResult.OK};Style(ok,Blue);bar.Controls.Add(ok);
                    dialog.Controls.Add(grid);dialog.Controls.Add(bar);dialog.AcceptButton=ok;
                    if(dialog.ShowDialog(this)!=DialogResult.OK||!(grid.CurrentRow?.Tag is Dictionary<string,object> chosen)||api.Session?.Instance!=instance)return;
                    if(MessageBox.Show(this,"Mở khóa ngay cho Picker "+LocalState.Get(chosen,"user_id")+"?","Xác nhận",MessageBoxButtons.YesNo,MessageBoxIcon.Question)!=DialogResult.Yes||api.Session?.Instance!=instance)return;
                    var response=await api.Relay("unlock",new{key=LocalState.Get(chosen,"key"),update_time=LocalState.Get(chosen,"update_time")});
                    if(LocalState.Get(response,"status")!="OK")throw new ApiException(0,"UNLOCK_"+LocalState.Get(response,"status"));
                    status.Text="Đã mở khóa Picker";
                }
            }finally{busyRoster=false;Buttons();}
        }
    }
}
